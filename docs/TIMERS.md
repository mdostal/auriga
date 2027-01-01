# Timers

This register lists every timer in Auriga that runs a cycle on a fixed interval
instead of in response to an event. Each entry gives its interval, how to change
it, how to turn it off, why it still exists, and what would remove it. The
machine-readable copy is `TIMERS` in `src/router/lib/config.mjs`;
`src/router/test/event-trigger.test.mjs` fails if the two disagree.

The rule (same as pantheon-v2's `docs/TIMERS.md`): work starts on an event.
A timer is only a safety net, and it has to be listed here with an off switch.

## router-safety-sweep

| | |
|---|---|
| Where | `src/router/lib/event-trigger.mjs` `createCycleScheduler`, run by the daemon loop in `src/router/auriga-router.mjs` |
| Interval | 10 min after the previous cycle ended (`CAPS.sweepMs`) |
| Change it | `AURIGA_SWEEP_SECONDS` |
| Off switch | `AURIGA_SWEEP_ENABLED=0` |
| Since | PANT-2102 (replaced the fixed 75 s `CAPS.cycleMs` loop) |

The router daemon runs a cycle when core-api delivers a bus event that can give
it work: a board change (`board:*`), a task run ending (`agui:activity` with an
agent run completed or failed), a merged PR (`github:pr-merged`), or a lane or
worker change. Events are coalesced over `AURIGA_EVENTS_DEBOUNCE_MS` (3 s), and
two cycle starts are at least `AURIGA_EVENTS_MIN_GAP_MS` (10 s) apart.

**Why it stays.** Webhook delivery is best effort. The sweep catches events
that were lost or sent while the router was down. It also re-posts the core-api
subscription, and it drives assigned-idle recovery (`CAPS.assignedIdleStaleMs`)
on a quiet board.

**With it off,** event-driven cycles keep working. An idle board then runs no
cycle and writes no heartbeat. Set `AURIGA_HEALTH_MAX_AGE_MS` so the
healthcheck does not report the router stale. By default the healthcheck allows
2 × the sweep interval.

**What removes it.** Nothing planned. Some sweep stays as long as delivery is
best effort.
