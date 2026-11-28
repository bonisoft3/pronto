---
description: Fix one defect with sayt's TDD loop and end in a commit — the unit you commit
argument-hint: "<the defect, as behavior>"
allowed-tools: Bash, Read, Write, Edit, Glob, Grep, Skill, Agent
---

# One bugfix

The defect: **$ARGUMENTS**

Read `${CLAUDE_PLUGIN_ROOT}/skills/pronto-bugfix/SKILL.md` and follow it. In
Claude Code, the red–green ping-pong is the `sayt:tdd` skill; for a fix
confined to one layer, dispatch the `sayt:sayt-dev-loop` agent and let it own
the loop. End with the commit and stop: pushing, opening a pull request and
merging are the user's to ask for.
