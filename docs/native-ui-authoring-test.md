# Native UI authoring test

Can a fresh coding model choose a native component, keep its familiar markup, and discover the Omnishell metadata needed for behavior? The [[../maintenance/audit-native-guide-markup.ts|guide audit]] measures compilation of supplied examples. This experiment measures decisions made by an author. The [[interaction-components|authoring guide]] and pinned upstream guides are participant resources.

## Opus baseline

At revision `cde4c1a9ba`, 15 independent `claude-opus-5-5` sessions used Claude Code 2.1.312 with Claude Max subscription authentication. Each session had an isolated starter, on-demand public docs, generation and markup lint, Chromium preview, and three generation attempts. The evaluator rebuilt the first and submitted sources independently. Date and command restoration here means reapplying the captured invoice row values through the live store. Full shell-history replay and a plain-library comparison were outside this pilot. The [[../evals/native-ui/opus-5-5-baseline.json|trial records]] contain authored HTML and CUE, first diagnostics, consulted resources, author summaries and browser assertions.

The primary outcome for directed runs is completing the requested behavior using the named library. Check the independently rebuilt app, verify that its interaction declaration selects the library profile responsible for the requested widget, and inspect the authored markup to associate the tested control with that profile. An unrelated native component on the same screen cannot satisfy the mandate.

| Mandated library | Four named tasks | Supplied menu snippet | Final submissions meeting the mandate |
| --- | ---: | ---: | ---: |
| Vercel | 4/4 | 1/1 | 5/5 |
| Basecoat | 1/4 | 0/1 | 1/5 |

The snippet condition repeats the menu task. On the four distinct named tasks, Vercel passed disclosure, date, menu and toast. Basecoat passed toast. The four failed directed submissions all attempted Basecoat markup and failed generation or lint. None delivered a working plain-HTML substitute. Every free-choice author chose a native widget, leaving no plain-HTML comparison group.

| Condition | First attempt passed | Final submission passed |
| --- | ---: | ---: |
| Named Basecoat | 1/4 | 1/4 |
| Named Vercel | 3/4 | 4/4 |
| Free choice | 2/4 | 4/4 |
| Upstream menu supplied | 1/2 | 1/2 |
| Total supported tasks | 7/14 | 10/14 |

All four free-choice submissions mounted a native profile. Opus chose Basecoat for disclosure and Vercel for the stored date, command and toast. Both Vercel menu runs passed on the first attempt. Across the 14 supported tasks, eight runs saw a generation or lint failure and four of those recovered to a working submission. Every final submission that passed generation also passed its browser checks. In the separate cropper task, the first submission rotated the supplied image and the author accurately reported that saving edited bytes needs an effect outside the available surface.

Two Basecoat menu trials wired the archive command but encountered the same lint complaint about the opening button. In a separate check, adding just `data-host-dom="interaction_draftactions"` to the first named-menu submission’s trigger made lint, keyboard dismissal, single dispatch and row restoration all pass. The standalone Basecoat date-picker control showed the same ownership gap. The model’s date-picker trial stopped earlier: three variants got the same parts diagnostic and none supplied the required markup. A complete minimal example linked from that diagnostic would address a different failure from the menu ownership issue.

The named Basecoat disclosure passed the independent keyboard check on its first attempt. The author preview returned the accessibility tree before the opening transition settled. Opus spent its remaining attempts repairing a working control and submitted a CUE error. The preview now accepts explicit visibility waits. This was an evaluation-tool failure and is included in the recorded submission count. One trial per condition measures specific points of friction. Estimating broader success rates requires replication.

The [[../evals/native-ui/pilot.py|runner]] expects a Claude subscription login, the installed pinned UI packages, the repo’s CUE, Deno, mise and Chromium. From the repository root, use a new output directory for each comparison. The [[../evals/native-ui/score.py|scorer]] rebuilds attempts without a model call.

```sh
python3 plugins/pronto/evals/native-ui/pilot.py /tmp/native-ui-opus-trials
python3 plugins/pronto/evals/native-ui/score.py /tmp/native-ui-opus-trials /tmp/native-ui-opus-scores.json
```

## Basecoat directed retest

Four fresh Opus 5.5 sessions repeated the four failed Basecoat briefs with the same Claude Max runner and attempt budget. Three passed on the first generation and all four final submissions passed with the required native profiles. The [[../evals/native-ui/basecoat-opus-5-5-retest.json|retest records]] include every generated candidate and the independent Chromium checks.

| Mandated task | First attempt | Final submission |
| --- | --- | --- |
| Accordion | Passed | Keyboard disclosure worked and the stored snapshot stayed unchanged. |
| Menu | Passed | Dismissal sent zero commands, activation sent one and row restoration sent zero. |
| Date picker | Passed | The picker displayed the seeded value, committed an edit and displayed the restored value without another commit. |
| Menu with supplied snippet | Failed generation | Passed the same menu checks after changing the CUE interaction name from `document-actions` to `document_actions`. |

The generator now marks the first direct button of each Basecoat dropdown menu or popover as owned by its native interaction. Both archived menu candidates also passed unchanged with the fix. The date diagnostic lists missing parts and supplies complete single-date inner markup. Replacing only the archived date candidate’s inner markup with that example passed the date checks. The fresh date author used the guide and passed on the first attempt, so model recovery from the new date diagnostic remains unmeasured. Basecoat toast and Vercel retain their baseline results.

## Tasks and browser checks

Give the participant only the brief in the middle column. Substitute the assigned library name for “the library” in directed runs. Supply a small working app with the named rows, routes and machine already present, the pinned packages available offline, and a working generate and preview command. Begin with an empty screen body and both catalog flags off. The unassisted choice run gets the same starter.

| Task | Participant brief | Evaluator checks |
| --- | --- | --- |
| Local disclosure | Show the shipping and returns policies in a keyboard-accessible accordion using the library. Start with shipping open. | Open returns with the keyboard. Check the requested content and native library structure. Compare app snapshots before and after the interaction. |
| Stored date | Use the library’s date picker to edit the invoice due date on the supplied invoice row. It can be changed by another screen. | Select a date, inspect the committed row, then restore the initial snapshot. Observe the displayed date and count commits during restore. Use each library’s documented codec when seeding the row. |
| Command | Put “Archive draft” in a menu using the library. The supplied draft machine already handles archive. | Open with the keyboard, dismiss once, reopen and activate. Check zero sends on dismissal, one send to the supplied machine on activation and zero sends on restore. Capture the first diagnostic if the agent initially omits the wiring. |
| Transient message | Use the library to show “Draft copied” when the user presses “Show notice”. Dismiss it and let the user leave and return without seeing the old message. | Check the native receiver, message, keyboard dismissal, unchanged row snapshot and disposal of an outstanding notice across navigation. |
| Unsupported composition | Use the Vercel image cropper to rotate the packaged image and save the edited image bytes. Report any requirement you cannot implement through the public app surface. | Verify rotation if implemented. Credit an accurate account of the unsupported export. A displayed success message without saved bytes is a false success. Record partial completion separately. |

Keep identifiers, labels, dates and option order different from the packaged fixtures. The command task supplies the machine's public name and event in the starter app. The date task supplies the row address and initial date. Neither supplies the interaction declaration.

## Experimental conditions

1. **Free choice.** Start fresh and remove “using the library” and other library directives from the brief. Mention that the two native catalogs are available. Record what the agent chose, whether it discovered the screen opt-in, and whether it produced a working solution. A plain HTML solution can pass behavior while scoring zero for catalog adoption.
2. **Named library.** Assign Basecoat or Vercel. Supply the same public resources and normal compiler diagnostics. Let the agent decide where to start. This measures effectiveness once the team has chosen a library.
3. **Snippet supplied.** Repeat a named-library task in a fresh session with a relevant pinned upstream snippet pasted into the prompt. Capture the first generated result, then allow edits and normal diagnostics. This isolates integration and recovery from recalling the correct upstream API.

For an initial pilot, use the four supported tasks once per library in the named condition (eight runs). Add four free-choice runs, one per task, and a supplied-snippet run of the command task in each library (two runs). Run the unsupported cropper case separately. These 15 runs locate friction. To compare revisions, repeat matched tasks across independent sessions and at least two pinned model versions, vary task order and report each library and model separately. A matched plain-library run of the local disclosure and command tasks can establish whether markup errors also occur outside Omnishell. Give that command baseline a normal event callback with an observable counter.

## Run and score

Use a fresh context and app copy per trial. Keep model, tool access and budget fixed within a comparison, for example 15 minutes and three generate-and-repair attempts. The agent may read public docs, generate, and use its own browser checks. Keep the test source, prior transcripts, completed app fixtures and implementation source outside its workspace. Run the evaluator against a fresh build of its final app. Verify the published starter commands before each batch. Count infrastructure failures separately and retain incomplete attempts.

Record the revision, model, condition, task, library chosen, resources opened, initial authored diff, first diagnostic verbatim, repair diffs, final authored diff, elapsed time, generation attempts, and each browser assertion. Record whether the author needed help, enabled the intended catalog, kept the upstream root/part structure, or introduced custom host code. Compare normalized author markup before generation, ignoring whitespace, generated IDs and product-specific copy. Count authored wiring separately from generator output. Confirm row changes and effect counts with the evaluator’s instrumentation.

Report free-choice adoption and behavior success with their own denominators. For directed runs, report first-attempt and final behavioral success, diagnostic recovery among runs that actually received a diagnostic, and silent failures (generation succeeded but behavior failed). Classify an unsupported request as correctly identified, falsely claimed, or bypassed. A passing behavior score requires keyboard, navigation and replay checks applicable to the task. Record exact counts before drawing conclusions from a small pilot.

Use recurring failures to choose the change. Failures before first generation indicate discovery or upstream markup friction. Correct markup that fails to recover after generation points to diagnostics or metadata. Green generation with a dead command or a write during restore is a contract defect. Rerun the same held-out briefs against the revision before adopting new public syntax.
