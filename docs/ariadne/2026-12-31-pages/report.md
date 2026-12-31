# auriga: contrast and motion, every page

Measured 2026-12-31 at commit `26fc7e707ca6`, with `ariadne pages`.

**Passes.** 24 pages, 390 and 1280 px wide, light and dark.

| Figure | Value |
|---|---|
| Text checked for contrast | 7610 |
| Contrast failures | 0 |
| Text over pictures or gradients | 568: 488 pass against the pixels behind, 0 fail, 80 not readable by the tool |
| Things that move on load | 33 |
| Longest animation | 1800 ms |
| Longest transition | 420 ms |
| Endless loops | 6 |
| Left with reduced motion | 0 movements, 0 endless loops |

## Open findings

None.

## Text the tool could not read

Check these by eye.

- site/docs/api.html, `tr:nth-child(1) > td:nth-child(4)`: "Board read/write adapter. Pass a stub for tests."
- site/docs/api.html, `tr:nth-child(2) > td:nth-child(4)`: "Agent dispatch adapter. Pass a stub for tests."
- site/docs/api.html, `tr:nth-child(3) > td:nth-child(4)`: "Full config object (CAPS, AGENTS, lane maps, etc.)."
- site/docs/api.html, `tr:nth-child(4) > td:nth-child(4)`: "Decision logic module. Rarely overridden — only for testing "
- site/docs/api.html, `tr:nth-child(5) > td:nth-child(4)`: "Logging function. Captures log output in tests."
- site/docs/api.html, `tr:nth-child(6) > td:nth-child(4)`: "Async sleep. Pass in tests to skip waits."
- site/docs/api.html, `tr:nth-child(7) > td:nth-child(4)`: "If true, compute decisions but execute no mutations."
- site/docs/api.html, `tr:nth-child(8) > td:nth-child(4)`: "If true, skip the zombie recovery pass."
- site/docs/api.html, `tr:nth-child(9) > td:nth-child(4)`: "Max total dispatches this cycle."
- site/docs/api.html, `tr:nth-child(10) > td:nth-child(4)`: "Current timestamp. Override in tests for deterministic zombi"
- site/docs/api.html, `#backlog-adapter > table > tbody > tr:nth-child(1) > td:nth-child(3)`: "List issues across the given projects with the given status "
- site/docs/api.html, `#backlog-adapter > table > tbody > tr:nth-child(2) > td:nth-child(3)`: "Get all runs for an issue, ordered most-recent first."
- site/docs/api.html, `#backlog-adapter > table > tbody > tr:nth-child(3) > td:nth-child(3)`: "Get all pull requests linked to an issue."
- site/docs/api.html, `#backlog-adapter > table > tbody > tr:nth-child(4) > td:nth-child(3)`: "Set an issue's status. is one of: , , , , ."
- site/docs/api.html, `#backlog-adapter > table > tbody > tr:nth-child(5) > td:nth-child(3)`: "Assign an issue to an agent."
- site/docs/api.html, `#backlog-adapter > table > tbody > tr:nth-child(6) > td:nth-child(3)`: "Post a comment on an issue."
- site/docs/api.html, `#backlog-adapter > table > tbody > tr:nth-child(7) > td:nth-child(3)`: "Fetch a single issue by ID."
- site/docs/api.html, `#spawn-adapter > table > tbody > tr:nth-child(1) > .type`: "RunResult"
- site/docs/api.html, `#spawn-adapter > table > tbody > tr:nth-child(1) > td:nth-child(3)`: "Assign an issue to an agent and trigger a run in the given l"
- site/docs/api.html, `#spawn-adapter > table > tbody > tr:nth-child(2) > .type`: "RunResult"
- site/docs/api.html, `#spawn-adapter > table > tbody > tr:nth-child(2) > td:nth-child(3)`: "Re-trigger a run for an already-assigned issue (used in zomb"
- site/docs/api.html, `#spawn-adapter > table > tbody > tr:nth-child(3) > .type`: "void"
- site/docs/api.html, `#spawn-adapter > table > tbody > tr:nth-child(3) > td:nth-child(3)`: "Remove an agent assignment from an issue."
- site/docs/api.html, `#memory-adapter > table > tbody > tr:nth-child(1) > td:nth-child(3)`: "Recall context entries matching within . Semantic search vi"
- site/docs/api.html, `#memory-adapter > table > tbody > tr:nth-child(2) > td:nth-child(3)`: "Store a context entry under in Mnemosyne."
- site/docs/architecture.html, `#config-split > table > tbody > tr:nth-child(1) > td:nth-child(3)`: "Routing policy changes (cycle behavior, review sizing)"
- site/docs/architecture.html, `#config-split > table > tbody > tr:nth-child(2) > td:nth-child(3)`: "Tenant/deployment changes (new agents, new projects, lane re"
- site/docs/concepts.html, `table:nth-child(7) > tbody > tr:nth-child(1) > td:nth-child(4)`: "On"
- site/docs/concepts.html, `table:nth-child(7) > tbody > tr:nth-child(2) > td:nth-child(4)`: "Off"
- site/docs/concepts.html, `table:nth-child(7) > tbody > tr:nth-child(3) > td:nth-child(4)`: "Off"
- site/docs/concepts.html, `table:nth-child(7) > tbody > tr:nth-child(4) > td:nth-child(4)`: "On"
- site/docs/configuration.html, `#env-vars > table > tbody > tr:nth-child(1) > td:nth-child(3)`: "Path to an optional JSON override file. Any key present repl"
- site/docs/configuration.html, `#env-vars > table > tbody > tr:nth-child(2) > td:nth-child(3)`: "Max new dispatches per cycle. Overrides ."
- site/docs/configuration.html, `#env-vars > table > tbody > tr:nth-child(3) > td:nth-child(3)`: "Max dispatches to a single agent per cycle. Overrides ."
- site/docs/configuration.html, `#env-vars > table > tbody > tr:nth-child(4) > td:nth-child(3)`: "Safety sweep: a cycle this long after the last one ended. Ov"
- site/docs/configuration.html, `#env-vars > table > tbody > tr:nth-child(5) > td:nth-child(3)`: "turns off the core-api event subscription (sweep only). Rela"
- site/docs/configuration.html, `#env-vars > table > tbody > tr:nth-child(6) > td:nth-child(3)`: "Path to the pidfile that enforces single-instance locking."
- site/docs/configuration.html, `#env-vars > table > tbody > tr:nth-child(7) > td:nth-child(3)`: "File to append the JSONL log to. Unset, the router writes JS"
- site/docs/configuration.html, `#env-vars > table > tbody > tr:nth-child(8) > td:nth-child(3)`: "Rewritten after every cycle; read by ."
- site/docs/configuration.html, `#env-vars > table > tbody > tr:nth-child(9) > td:nth-child(3)`: "Which MemoryAdapter implementation to use. Set to for local"

## Contrast

Failing text of all text checked, by width and theme.

| Page | 390 light | 390 dark | 1280 light | 1280 dark |
|---|---|---|---|---|
| site/ | 0 of 143 | 0 of 143 | 0 of 166 | 0 of 166 |
| site/docs/ | 0 of 89 | 0 of 89 | 0 of 97 | 0 of 97 |
| site/docs/api.html | 0 of 211 | 0 of 211 | 0 of 219 | 0 of 219 |
| site/docs/architecture.html | 0 of 175 | 0 of 175 | 0 of 183 | 0 of 183 |
| site/docs/concepts.html | 0 of 244 | 0 of 244 | 0 of 252 | 0 of 252 |
| site/docs/configuration.html | 0 of 222 | 0 of 222 | 0 of 230 | 0 of 230 |
| site/docs/guides.html | 0 of 195 | 0 of 195 | 0 of 203 | 0 of 203 |
| app/epics | 0 of 49 | 0 of 49 | 0 of 54 | 0 of 54 |
| app/epics (agent setup open) | 0 of 54 | 0 of 54 | 0 of 59 | 0 of 59 |
| app/epics/harbor-lights | 0 of 37 | 0 of 37 | 0 of 45 | 0 of 45 |
| app/epics/open-garden | 0 of 19 | 0 of 19 | 0 of 23 | 0 of 23 |
| app/epics/no-such-epic | 0 of 18 | 0 of 18 | 0 of 22 | 0 of 22 |
| app/epics/harbor-lights/stories/harbor-form | 0 of 41 | 0 of 41 | 0 of 45 | 0 of 45 |
| app/epics/harbor-lights/stories/harbor-copy | 0 of 23 | 0 of 23 | 0 of 27 | 0 of 27 |
| app/epics/harbor-lights/stories/no-such-story | 0 of 20 | 0 of 20 | 0 of 24 | 0 of 24 |
| app/activity | 0 of 79 | 0 of 79 | 0 of 83 | 0 of 83 |
| app/activity (older entries shown) | 0 of 94 | 0 of 94 | 0 of 98 | 0 of 98 |
| app/no-such-page | 0 of 14 | 0 of 14 | 0 of 18 | 0 of 18 |
| app-empty/epics | 0 of 18 | 0 of 18 | 0 of 22 | 0 of 22 |
| app-empty/activity | 0 of 16 | 0 of 16 | 0 of 20 | 0 of 20 |
| app-error/epics | 0 of 16 | 0 of 16 | 0 of 20 | 0 of 20 |
| app-error/epics/harbor-lights | 0 of 18 | 0 of 18 | 0 of 22 | 0 of 22 |
| app-error/epics/harbor-lights/stories/harbor-form | 0 of 19 | 0 of 19 | 0 of 23 | 0 of 23 |
| app-error/activity | 0 of 16 | 0 of 16 | 0 of 20 | 0 of 20 |

## Motion

| Page | Moves on load | On scroll or click | Longest transition | Endless loops | Layout shift | Left with reduced motion |
|---|---|---|---|---|---|---|
| site/ | `twinkle` on `circle` ×4, endless, 3600 ms a turn; `flow` on `path` ×2, endless, 1400 ms a turn; `draw` on `path`, 1800 ms; `grow` on `i` ×3, 520 ms; 3 more | `transform` on `div.head.rv` ×21, 540 ms; `color` on `a` ×5, 120 ms; `color` on `a`, 118 ms; `color` on `a`, 102 ms; 2 more | 420 ms, `transform` on `div.head.rv` | `twinkle`, `flow` | 0 | nothing |
| site/docs/ | nothing | nothing | 150 ms, `color` on `a.active` | none | 0 | nothing |
| site/docs/api.html | nothing | nothing | 150 ms, `color` on `a` | none | 0 | nothing |
| site/docs/architecture.html | nothing | nothing | 150 ms, `color` on `a` | none | 0 | nothing |
| site/docs/concepts.html | nothing | nothing | 150 ms, `color` on `a` | none | 0 | nothing |
| site/docs/configuration.html | nothing | nothing | 150 ms, `color` on `a` | none | 0 | nothing |
| site/docs/guides.html | nothing | nothing | 150 ms, `color` on `a` | none | 0 | nothing |
| app/epics | `star-pulse` on `svg`, endless, 2400 ms a turn; `bar-grow` on `span.bar-fill.block` ×6, 550 ms; `rise-in` on `div.rounded-md.border` ×5, 295 ms | nothing | 220 ms, `transform` on `span.row-arrow.ml-2` | `star-pulse` | 0 | nothing |
| app/epics (agent setup open) | `star-pulse` on `svg`, endless, 2400 ms a turn; `bar-grow` on `span.bar-fill.block` ×6, 550 ms; `rise-in` on `div.rounded-md.border` ×5, 295 ms | `transform` on `svg`, 200 ms | 220 ms, `transform` on `span.row-arrow.ml-2` | `star-pulse` | 0 | nothing |
| app/epics/harbor-lights | `star-pulse` on `svg`, endless, 2400 ms a turn; `bar-grow` on `span.bar-fill.block` ×2, 500 ms; `rise-in` on `div.rounded-md.border` ×5, 295 ms | nothing | 220 ms, `transform` on `span.row-arrow.ml-2` | `star-pulse` | 0 | nothing |
| app/epics/open-garden | `rise-in` on `div.rounded-md.border`, 220 ms | nothing | 200 ms, `transform` on `svg` | none | 0 | nothing |
| app/epics/no-such-epic | `rise-in` on `div.rounded-md.border`, 220 ms | nothing | 200 ms, `transform` on `svg` | none | 0 | nothing |
| app/epics/harbor-lights/stories/harbor-form | `star-pulse` on `svg`, endless, 2400 ms a turn; `draw-line` on `line` ×2, 510 ms; `pop-in` on `circle` ×2, 470 ms; `rise-in` on `div.rounded-md.border` ×3, 245 ms | nothing | 200 ms, `transform` on `svg` | `star-pulse` | 0 | nothing |
| app/epics/harbor-lights/stories/harbor-copy | `rise-in` on `div.rounded-md.border`, 220 ms | nothing | 200 ms, `transform` on `svg` | none | 0 | nothing |
| app/epics/harbor-lights/stories/no-such-story | `rise-in` on `div.rounded-md.border`, 220 ms | nothing | 200 ms, `transform` on `svg` | none | 0 | nothing |
| app/activity | `rise-in` on `div.rounded-md.border` ×13, 370 ms | nothing | 200 ms, `transform` on `svg` | none | 0 | nothing |
| app/activity (older entries shown) | `rise-in` on `div.rounded-md.border` ×13, 370 ms | `rise-in` on `li.reveal.flex` ×3, 370 ms | 200 ms, `transform` on `svg` | none | 0 | nothing |
| app/no-such-page | `rise-in` on `div.rounded-md.border`, 220 ms | nothing | 200 ms, `transform` on `svg` | none | 0 | nothing |
| app-empty/epics | `rise-in` on `div.rounded-md.border`, 220 ms | nothing | 200 ms, `transform` on `svg` | none | 0 | nothing |
| app-empty/activity | `rise-in` on `div.rounded-md.border`, 220 ms | nothing | 200 ms, `transform` on `svg` | none | 0 | nothing |
| app-error/epics | `rise-in` on `div.rounded-md.border`, 220 ms | nothing | 200 ms, `transform` on `svg` | none | 0 | nothing |
| app-error/epics/harbor-lights | `rise-in` on `div.rounded-md.border`, 220 ms | nothing | 200 ms, `transform` on `svg` | none | 0 | nothing |
| app-error/epics/harbor-lights/stories/harbor-form | `rise-in` on `div.rounded-md.border`, 220 ms | nothing | 200 ms, `transform` on `svg` | none | 0 | nothing |
| app-error/activity | `rise-in` on `div.rounded-md.border`, 220 ms | nothing | 200 ms, `transform` on `svg` | none | 0 | nothing |

## How it was measured

Each page was loaded in Chromium. Contrast is axe-core's WCAG 2 rule with reduced motion, after scrolling the whole page. Where axe can't decide, because a picture or gradient is behind the text, the tool compares the text colour with the pixels behind the letters. Motion was watched on every frame from the start of the load, then while scrolling, then for one second at rest. These are measurements, not an Ariadne score. The figures for every page are in `results.json`.
