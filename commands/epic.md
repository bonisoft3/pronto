---
description: Open or wrap an epic, the unit you advertise — write prfaq.md backwards from launch, or make it true, roll it out and build the campaign under prfaq/
argument-hint: "[epic name, or the launch it aims at]"
allowed-tools: Bash, Read, Write, Edit, Glob, Grep, Skill, Workflow, Agent, Artifact
---

# One epic

The epic: **$ARGUMENTS**

Read `${CLAUDE_PLUGIN_ROOT}/skills/pronto-epic/SKILL.md` and follow it. Draft
the landing page and social cards with the available `design` skill
(`${CLAUDE_PLUGIN_ROOT}/skills/pronto-change/references/design-tools.md`), then
build them from `DESIGN.md` and screenshots of the production app. Launch the
`product` seat with `run_in_background: true` on the Agent tool.
