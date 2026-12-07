import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, realpath, rm } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import * as vscode from "vscode";
import type { LineRange } from "../git";
import * as git from "../git";
import type { ReviewSession } from "../review/session";
import { type ChatModel, promptsWithinLimit, runChat, runCli } from "./engines";
import { appliesTo, baselineTargets, type Profile } from "./profiles";
import { buildBaselinePrompt, buildPrompt, type Finding, parseReviewOutput, placeFindings, type ReviewOutput } from "./review";

export type Engine =
  /** `model` is the one picked for this review (already in `args`); without it the CLI uses its own default. */
  | { kind: "cli"; id: string; executable: string; args: readonly string[]; model?: string }
  | { kind: "copilot"; id: "copilot"; model: ChatModel }
  /** An engine of smartPrReview.engines reached by URL. */
  | { kind: "url"; id: string; model: ChatModel };

/** How the engine is named in progress, summaries and comment footers. */
export function engineLabel(engine: Engine): string {
  if (engine.kind !== "cli") {
    return `${engine.id} (${engine.model.name})`;
  }
  return engine.model ? `${engine.id} (${engine.model})` : engine.id;
}

/** Content git shows for a binary file: never sent to a model. */
export function isBinary(text: string): boolean {
  return text.includes("\0");
}

export interface AiReviewOptions {
  session: ReviewSession;
  profiles: readonly Profile[];
  engine: Engine;
  /** Folder for the temporary worktrees of CLI engines (the extension's global storage). */
  worktrees: string;
  timeoutMs: number;
  labelComments: boolean;
  /** Language of the comments and summary (see aiLanguage). */
  language: string;
  token: vscode.CancellationToken;
  log: vscode.LogOutputChannel;
}

export interface AiReviewResult {
  drafts: number;
  /** Profiles that produced an answer (even an empty one). */
  reviewed: string[];
  failures: { profile: string; error: string }[];
}

/**
 * Reviews the open pull request with each profile in parallel (one at a time with a URL engine) and turns the findings into drafts plus a
 * summary section per profile. CLI engines read a detached worktree of the head, removed at the end.
 * The engines are stopped when the review is cancelled, and also when another pull request is opened or
 * this one is refreshed: their findings would be discarded.
 */
export async function runAiReview(options: AiReviewOptions): Promise<AiReviewResult> {
  const c = options.session.require();
  const root = options.session.repoRoot;
  const stop = new vscode.CancellationTokenSource();
  const watchers = [
    options.token.onCancellationRequested(() => stop.cancel()),
    options.session.onDidChange(() => {
      if (options.session.current !== c) {
        stop.cancel();
      }
    }),
  ];
  if (options.token.isCancellationRequested) {
    stop.cancel();
  }
  const o: AiReviewOptions = { ...options, token: stop.token };
  const changed = vscode.l10n.t("The pull request changed during the review (another one was opened, or it was refreshed). Run the review again.");
  let worktree: string | undefined;
  try {
    if (o.engine.kind === "cli") {
      // The creation time in the name lets cleanupWorktrees find folders left by a VS Code that closed mid-review.
      const path = join(o.worktrees, `pr-${c.pr.id}-${Date.now()}-${randomUUID()}`);
      await mkdir(o.worktrees, { recursive: true });
      await git.addWorktree(root, path, c.pr.headSha);
      // Only after it exists (git cleans up a failed add), and inside the try: a worktree that fails to be sanitized is still removed.
      worktree = path;
      await removeAgentConfiguration(worktree, (message) => o.log.warn(message));
    }
    const result: AiReviewResult = { drafts: 0, reviewed: [], failures: [] };
    const review = async (profile: Profile) => ({ profile, output: await reviewWithProfile(o, profile, worktree) });
    // A URL engine gets one profile at a time: a local server queues the other requests, and their wait would count against the timeout.
    let previous: Promise<unknown> = Promise.resolve();
    const inTurn = (profile: Profile) => {
      const run = previous.then(
        () => review(profile),
        () => review(profile),
      );
      previous = run;
      return run;
    };
    // allSettled: every engine has exited before the worktree is removed, even when one is cancelled.
    const settled = await Promise.allSettled(o.profiles.map(o.engine.kind === "url" ? inTurn : review));
    const outputs = settled.map((s, i) => {
      if (s.status === "fulfilled") {
        return s.value;
      }
      if (s.reason instanceof vscode.CancellationError) {
        // Stopped because the pull request changed, not by the user: say so.
        if (!options.token.isCancellationRequested) {
          result.failures.push({ profile: o.profiles[i].name, error: changed });
        }
      } else {
        const error = s.reason instanceof Error ? s.reason.message : String(s.reason);
        const stderr = (s.reason as { stderr?: string })?.stderr?.trim();
        o.log.error(`${o.profiles[i].name} with ${engineLabel(o.engine)}: ${error}${stderr ? `\n${stderr}` : ""}`);
        result.failures.push({ profile: o.profiles[i].name, error });
      }
      return undefined;
    });
    if (options.token.isCancellationRequested && settled.some((s) => s.status === "rejected" && s.reason instanceof vscode.CancellationError)) {
      throw new vscode.CancellationError();
    }
    for (const done of outputs) {
      // Profiles that match no changed file did not review anything.
      if (!done?.output) {
        continue;
      }
      // Findings belong to the pull request (and head) that was reviewed, not to whatever is open now.
      if (o.session.current !== c) {
        result.failures.push({ profile: done.profile.name, error: changed });
        continue;
      }
      result.drafts += await applyOutput(o, done.profile, done.output);
      result.reviewed.push(done.profile.name);
    }
    return result;
  } finally {
    for (const watcher of watchers) {
      watcher.dispose();
    }
    stop.dispose();
    if (worktree) {
      await git.removeWorktree(root, worktree).catch((error) => o.log.warn(`Could not remove ${worktree}: ${String(error)}`));
    }
  }
}

/** Folders and files of agent configuration and instructions that CLIs load from a repository, folded. */
const AGENT_FOLDERS = new Set([".claude", ".cursor", ".codex", ".gemini"]);
const AGENT_FILES = new Set([
  ".mcp.json",
  ".cursorrules",
  "claude.md",
  "claude.local.md",
  "agents.md",
  "agents.override.md",
  "gemini.md",
  "copilot-instructions.md",
]);

/** Folds a name the way filesystems do (any case; ſ is s, the Kelvin sign is k): over-matching only deletes more. */
const fold = (name: string) => name.toUpperCase().toLowerCase();

/**
 * The worktree is the pull request's head, so its agent configuration (hooks, MCP servers, rules,
 * instructions) is written by the pull request author: remove it before an engine starts there. Names
 * match folded (on macOS and Windows a CLI opening AGENTS.md gets AGENTS.MD, and on APFS AGENTſ.md), and
 * symbolic links go too: one could make a file outside the worktree look like part of the pull request.
 *
 * Nothing is ever deleted through a link: links are unlinked first (never followed), and every other path
 * is removed only when its parent really lies inside the worktree (on a case-insensitive disk a link and a
 * folder of the pull request can share a name). Afterwards the disk itself is probed for every canonical
 * name, which catches spellings the index does not show but the filesystem resolves.
 */
export async function removeAgentConfiguration(dir: string, warn: (message: string) => void = console.warn): Promise<void> {
  // "<mode> <object> <stage>\t<path>"; mode 120000 is a symbolic link.
  const entries = (await git.git(dir, ["ls-files", "-z", "--cached", "--stage"])).split("\0").filter(Boolean);
  const links = new Set<string>();
  const doomed = new Set<string>();
  for (const entry of entries) {
    const file = entry.slice(entry.indexOf("\t") + 1);
    const parts = file.split("/");
    const folder = parts.findIndex((part) => AGENT_FOLDERS.has(fold(part)));
    if (entry.startsWith("120000 ")) {
      links.add(file);
    }
    if (folder >= 0) {
      doomed.add(parts.slice(0, folder + 1).join("/"));
    } else if (AGENT_FILES.has(fold(parts[parts.length - 1]))) {
      doomed.add(file);
    }
  }
  const root = await realpath(dir);
  const inside = (parent: string) => (parent + sep).startsWith(root + sep);
  const remove = async (path: string) => {
    // Only "does not exist" lets a path go; any other error (e.g. ENAMETOOLONG) must not fail open.
    const exists = await lstat(path).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") {
          return false;
        }
        throw error;
      },
    );
    if (!exists) {
      return;
    }
    const parent = await realpath(dirname(path)).catch(() => undefined);
    if (parent === undefined || !inside(parent)) {
      warn(`Not removing ${path}: its parent is not a real folder inside the worktree (reached through a link, or it could not be resolved)`);
      return;
    }
    // A link is unlinked, never followed; rm does the same for the last component, and the parent is inside.
    await rm(path, { recursive: true, force: true });
  };
  for (const link of links) {
    await remove(join(dir, link));
  }
  for (const path of doomed) {
    await remove(join(dir, path));
  }
  // The index shows the names of the pull request; the disk shows what the filesystem resolves them to.
  const canonical = [...AGENT_FOLDERS, ...AGENT_FILES];
  const walk = async (folder: string): Promise<void> => {
    for (const name of canonical) {
      await remove(join(folder, name));
    }
    for (const child of await readdir(folder, { withFileTypes: true })) {
      // Every link goes, whatever its name or the index says; it is unlinked, never followed.
      if (child.isSymbolicLink()) {
        await remove(join(folder, child.name));
      } else if (child.isDirectory() && !(folder === dir && child.name === ".git")) {
        await walk(join(folder, child.name));
      }
    }
  };
  await walk(dir);
}

/** The answer of the engine for `profile`, logged whole when it is not the expected JSON. */
function parseAnswer(o: AiReviewOptions, profile: Profile, answer: string): ReviewOutput {
  try {
    return parseReviewOutput(answer);
  } catch (error) {
    o.log.error(`Answer for ${profile.name} with ${engineLabel(o.engine)}:\n${answer}`);
    throw error;
  }
}

/**
 * Checks each service folder the pull request touches against a baseline: the files the baseline names, whole and
 * as the head has them, instead of the diff. Every engine gets them in the prompt. Undefined when it applies to no folder.
 */
async function reviewBaseline(o: AiReviewOptions, baseline: Profile, worktree: string | undefined): Promise<ReviewOutput | undefined> {
  const c = o.session.require();
  const root = o.session.repoRoot;
  const targets = await baselineTargets(root, c.pr.headSha, c.files, baseline.files ?? []);
  if (targets.length === 0) {
    return undefined;
  }
  const summaries: string[] = [];
  const findings: Finding[] = [];
  const errors: string[] = [];
  for (const { folder, files, missing } of targets) {
    const contents = new Map<string, string>();
    for (const path of files) {
      const text = await git.showFile(root, c.pr.headSha, path);
      if (!isBinary(text)) {
        contents.set(path, text);
      }
    }
    // ponytail: one prompt per folder, never split; a baseline that names more than the model takes is reported, not halved.
    const prompt = buildBaselinePrompt(baseline, folder, contents, missing, o.language);
    o.log.trace(`Prompt for ${baseline.name} in ${folder}:\n${prompt}`);
    try {
      let answer: string;
      if (o.engine.kind === "cli") {
        answer = await runCli(o.engine.executable, o.engine.args, prompt, worktree ?? root, o.token, o.timeoutMs);
      } else {
        const { skipped } = await promptsWithinLimit(o.engine.model, [folder], async () => prompt, o.token);
        if (skipped.length) {
          summaries.push(vscode.l10n.t("Not reviewed, too large for the model: {0}", folder));
          continue;
        }
        answer = await runChat(o.engine.model, prompt, o.token, o.timeoutMs);
      }
      const output = parseAnswer(o, baseline, answer);
      if (output.summary) {
        summaries.push(`**${folder}**: ${output.summary}`);
      }
      // Engines name a file from the folder, or by its absolute path in the worktree.
      const inFolder = (file: string) =>
        files.find((path) => file === path || file.endsWith(`/${path}`)) ?? (file.startsWith(`${folder}/`) ? file : `${folder}/${file}`);
      findings.push(...output.findings.map((f) => ({ ...f, file: inFolder(f.file) })));
    } catch (error) {
      if (error instanceof vscode.CancellationError) {
        throw error;
      }
      errors.push(error instanceof Error ? error.message : String(error));
      o.log.error(`${baseline.name} in ${folder} with ${engineLabel(o.engine)}: ${errors[errors.length - 1]}`);
    }
  }
  if (errors.length === targets.length) {
    throw new Error(errors[0]);
  }
  if (errors.length) {
    summaries.push(vscode.l10n.t("{0} of {1} part(s) of this review failed: {2}", errors.length, targets.length, [...new Set(errors)].join("; ")));
  }
  return { summary: summaries.join("\n\n"), findings };
}

async function reviewWithProfile(o: AiReviewOptions, profile: Profile, worktree: string | undefined): Promise<ReviewOutput | undefined> {
  if (profile.files) {
    return reviewBaseline(o, profile, worktree);
  }
  const c = o.session.require();
  const root = o.session.repoRoot;
  const files = c.files.filter((f) => f.status !== "D" && appliesTo(profile, f.path)).map((f) => f.path);
  if (files.length === 0) {
    return undefined;
  }
  // With the old path of renamed files, so a rename is not sent as a whole new file.
  const diffOf = (paths: readonly string[]) =>
    git.diffText(
      root,
      c.mergeBase,
      c.pr.headSha,
      c.files.filter((f) => paths.includes(f.path)).flatMap((f) => (f.oldPath ? [f.oldPath, f.path] : [f.path])),
    );
  const context = { language: o.language, title: c.pr.title, description: c.pr.body };
  const parse = (output: string) => parseAnswer(o, profile, output);
  if (o.engine.kind === "cli") {
    const prompt = buildPrompt(profile, files, await diffOf(files), context);
    o.log.trace(`Prompt for ${profile.name}:\n${prompt}`);
    return parse(await runCli(o.engine.executable, o.engine.args, prompt, worktree ?? root, o.token, o.timeoutMs));
  }
  // Copilot and URL engines cannot read the repository: they get the new version of each file too, in parts that fit the window.
  const model = o.engine.model;
  const { prompts, skipped } = await promptsWithinLimit(
    model,
    files,
    async (batch, withContents) => {
      const contents = new Map<string, string>();
      for (const path of withContents ? batch : []) {
        const text = await git.showFile(root, c.pr.headSha, path);
        if (!isBinary(text)) {
          contents.set(path, text);
        }
      }
      return buildPrompt(profile, batch, await diffOf(batch), { ...context, contents });
    },
    o.token,
  );
  const outputs: ReviewOutput[] = [];
  const errors: string[] = [];
  for (const prompt of prompts) {
    o.log.trace(`Prompt for ${profile.name}:\n${prompt}`);
    try {
      outputs.push(parse(await runChat(model, prompt, o.token, o.timeoutMs)));
    } catch (error) {
      if (error instanceof vscode.CancellationError) {
        throw error;
      }
      errors.push(error instanceof Error ? error.message : String(error));
      o.log.error(`${profile.name} with ${engineLabel(o.engine)}: ${errors[errors.length - 1]}`);
    }
  }
  if (prompts.length > 0 && errors.length === prompts.length) {
    throw new Error(errors[0]);
  }
  const notes = [
    errors.length
      ? vscode.l10n.t("{0} of {1} part(s) of this review failed: {2}", errors.length, prompts.length, [...new Set(errors)].join("; "))
      : "",
    skipped.length ? vscode.l10n.t("Not reviewed, too large for the model: {0}", skipped.join(", ")) : "",
  ];
  return { summary: [...outputs.map((p) => p.summary), ...notes].filter(Boolean).join("\n\n"), findings: outputs.flatMap((p) => p.findings) };
}

async function applyOutput(o: AiReviewOptions, profile: Profile, output: ReviewOutput): Promise<number> {
  const c = o.session.require();
  const paths = c.files.filter((f) => f.status !== "D").map((f) => f.path);
  // A baseline's paths are already whole (see reviewBaseline), and may name files the pull request does not change:
  // matching them by their ending would move a finding to a changed file of the same name elsewhere.
  const findings = profile.files ? output.findings : output.findings.map((f) => ({ ...f, file: changedPath(f.file, paths) }));
  const commentable = new Map<string, LineRange[] | "all">();
  const changed = new Map<string, LineRange[]>();
  const lineCounts = new Map<string, number>();
  for (const path of new Set(findings.map((f) => f.file))) {
    const file = c.files.find((f) => f.path === path && f.status !== "D");
    if (file) {
      commentable.set(path, await o.session.commentableRanges(path));
      changed.set(path, await git.changedRanges(o.session.repoRoot, c.mergeBase, c.pr.headSha, file));
      lineCounts.set(path, countLines(await git.showFile(o.session.repoRoot, c.pr.headSha, path)));
    }
  }
  const placement = placeFindings(findings, {
    profile: profile.name,
    engine: engineLabel(o.engine),
    commentable,
    changed,
    lineCounts,
    label: o.labelComments,
    baseline: profile.files !== undefined,
  });
  for (const f of placement.discarded) {
    o.log.warn(`${profile.name}: dropped a finding about ${f.file}, which is not part of the pull request`);
  }
  for (const f of placement.unchanged) {
    o.log.warn(`${profile.name}: dropped a finding on ${f.file}:${f.line}, a line the pull request does not change: ${f.message}`);
  }
  for (const d of placement.drafts) {
    await o.session.addDraft(d.path, d.startLine, d.endLine, d.body, d.origin);
  }
  const summary = [output.summary, ...placement.summaryLines].filter(Boolean).join("\n\n");
  if (summary) {
    await o.session.appendSummary(o.labelComments ? `### ${profile.name} (${engineLabel(o.engine)})\n\n${summary}` : summary);
  }
  return placement.drafts.length;
}

/** The changed file a finding names; engines sometimes use its absolute path in the worktree. */
function changedPath(file: string, paths: readonly string[]): string {
  if (paths.includes(file)) {
    return file;
  }
  return paths.filter((p) => file.endsWith(`/${p}`)).sort((a, b) => b.length - a.length)[0] ?? file;
}

function countLines(text: string): number {
  return text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

/**
 * Removes review worktrees older than `maxAgeMs` (left when VS Code closed during a review) and forgets
 * missing ones. Younger folders may belong to a review running in another window.
 */
export async function cleanupWorktrees(repoRoot: string, folder: string, maxAgeMs: number): Promise<void> {
  for (const name of await readdir(folder).catch(() => [])) {
    const created = Number(/^pr-\d+-(\d+)-/.exec(name)?.[1]);
    if (!created || Date.now() - created < maxAgeMs) {
      continue;
    }
    const dir = join(folder, name);
    await git.removeWorktree(repoRoot, dir).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
  await git.pruneWorktrees(repoRoot);
}
