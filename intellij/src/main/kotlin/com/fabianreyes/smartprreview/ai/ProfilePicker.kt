package com.fabianreyes.smartprreview.ai

import com.fabianreyes.smartprreview.SmartPrReviewBundle.message
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.DialogWrapper
import com.intellij.ui.components.JBCheckBox
import com.intellij.ui.components.JBLabel
import com.intellij.util.ui.JBUI
import com.intellij.util.ui.UIUtil
import java.awt.GridBagConstraints
import java.awt.GridBagLayout
import javax.swing.JComponent
import javax.swing.JPanel

/** The picker's headings by the index of the profile they go above: none without baselines, which [loadProfiles] puts last. */
fun profileHeadings(profiles: List<Profile>): Map<Int, String> {
    val firstBaseline = profiles.indexOfFirst { it.files != null }
    if (firstBaseline < 0) return emptyMap()
    return listOfNotNull((0 to message("ai.reviewProfiles")).takeIf { firstBaseline > 0 }, firstBaseline to message("ai.baseline")).toMap()
}

/** Checkbox per profile, the baselines under their own heading; the ones in [applicable] (see [profilesThatApply]) come checked. */
class ProfilePicker(project: Project, private val profiles: List<Profile>, applicable: Set<Profile>) : DialogWrapper(project) {
    private val applies = profiles.map { it in applicable }
    private val boxes = profiles.mapIndexed { i, p ->
        val origin = when {
            p.source == Profile.Source.BUNDLED -> message("ai.bundled")
            p.local -> message("ai.local")
            else -> ""
        }
        val text = listOf(p.name, p.description, origin.takeIf { it.isNotEmpty() }?.let { "($it)" }).filter { !it.isNullOrEmpty() }.joinToString(" · ")
        JBCheckBox(text, applies[i]).apply { putClientProperty("html.disable", true) }
    }

    init {
        title = message("ai.reviewWithAi")
        init()
    }

    val selected: List<Profile> get() = profiles.filterIndexed { i, _ -> boxes[i].isSelected }

    override fun createCenterPanel(): JComponent {
        val panel = JPanel(GridBagLayout())
        val c = GridBagConstraints().apply { gridx = 0; anchor = GridBagConstraints.WEST; weightx = 1.0; fill = GridBagConstraints.HORIZONTAL }
        panel.add(JBLabel(message("ai.chooseProfiles")), c)
        val headings = profileHeadings(profiles)
        boxes.forEachIndexed { i, box ->
            headings[i]?.let { panel.add(JBLabel(it).apply { border = JBUI.Borders.emptyTop(8) }, c) }
            panel.add(box, c)
            if (!applies[i]) panel.add(JBLabel(message(if (profiles[i].files != null) "ai.noMatchBaseline" else "ai.noMatch")).apply {
                foreground = UIUtil.getContextHelpForeground()
                border = JBUI.Borders.emptyLeft(24)
            }, c)
        }
        return panel
    }
}
