# Review seats

Launch selected seats in the background at the triggers below and continue
to the next rung. When calls block, use the [host adapter](../SKILL.md#host-adapter)
to batch reviews after the first green commit.

Select a seat only when an artifact it owns changes. Read its linked charter
and the active team file (`teams/{squad,studio,arcade,ops}.md`) so the seat
carries both its Pronto surface contract and the team's business bar.

| Rung | Trigger | Seat | Select when | Blocking contract (settled before handoff) |
| --- | --- | --- | --- | --- |
| 1. Spec / Oracle | Oracle drafted (`DESIGN.md`, `ir.html` `#screens` / `#flows`) | [Product](../../../teams/seats/product.md) | `brief.md`, `DESIGN.md`, `ir.html` framing/flows/storyboards, or `acceptance.md` changes | Journeys, recovery roads, and the visual system honor an accepted oracle. |
| 2. Schema / Generate | `sayt generate && sayt lint` exit `0` | [Architect](../../../teams/seats/architect.md) | `ir.html` topology, `program.cue`, `seed.cue`, RLS, migrations, CDC pipelines, or hatches change | Access policy, idempotence, and lattice boundaries have a concrete failure scenario. |
| 3. Code / Unit | First green commit after simplification | [Engineer](../../../teams/seats/engineer.md) | `shell/handlers/*.js`, `shell/screens/*.{html,css}`, `shell/shared/*.css`, units/hatches, or drivers change | Authored code uses platform seams, styles all states across viewports, and keeps Jessie reducers pure and minimal. |
| 4. System / Verify | `sayt integrate` + live browser playtest + `journal.html` | [QA](../../../teams/seats/qa.md) | Acceptance IDs, test spans/drivers, user-visible behavior, or `journal.html` changes | Claimed behavior is covered by a genuinely falsifiable check and verified in a live browser playtest with real screenshots in `journal.html`. |

Fold confirmed findings into the change. The command gates remain the source of truth for emitted
trees, types, lint, tests, and integration.
