package com.fabianreyes.smartprreview.auth

import com.fabianreyes.smartprreview.SmartPrReviewBundle.message
import com.fabianreyes.smartprreview.http.HttpError
import com.intellij.openapi.ui.Messages

/**
 * GitHub sign-in: a personal access token (repo scope) stored in Secrets. The accounts of the JetBrains GitHub plugin
 * are not used: since 2026.3 their tokens are internal to that plugin.
 */
class GitHubAuth(
    private val secrets: Secrets = PasswordSafeSecrets,
    /** Asks the user for a token; null when cancelled. */
    private val prompt: () -> String? = ::promptGitHubPatDialog,
) : Auth {
    private val key = "smartPrReview.github.pat"

    private fun token(): String? = secrets.get(key)

    override fun isSignedIn(): Boolean = token() != null

    override fun signIn(force: Boolean) = promptPat()

    override fun authorization(): String = "Bearer " + (token() ?: throw HttpError(401, "Not signed in to GitHub"))

    /** Asks for a personal access token. An empty answer removes the stored one; cancel keeps it. */
    fun promptPat() {
        val value = prompt() ?: return
        secrets.set(key, value.trim().ifEmpty { null })
    }
}

private fun promptGitHubPatDialog(): String? =
    Messages.showPasswordDialog(message("auth.github.pat.prompt"), message("auth.github.pat.title"))
