```bash
curl -fsSL https://mdostal.github.io/auriga/install.sh | bash
```

# Auriga

[![CI](https://github.com/mdostal/auriga/actions/workflows/ci.yml/badge.svg)](https://github.com/mdostal/auriga/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![OSS](https://img.shields.io/badge/OSS-friends%20welcome-blueviolet)](CONTRIBUTING.md)
[![Docs site](https://img.shields.io/badge/docs-mdostal.github.io%2Fauriga-orange)](https://mdostal.github.io/auriga/)

**The router god of [Pantheon](https://github.com/mdostal/pantheon-v2).** Auriga senses board
state and dispatches each unit of work to the right lane and agent — the PM/router of the
Pantheon SDLC pipeline.

📖 Full docs + architecture: **[mdostal.github.io/auriga](https://mdostal.github.io/auriga/)**

## What & why

A swarm of agents building software needs a single thing deciding *who* does *what* and *when* —
otherwise tickets pile up unassigned, hive-authored stories get routed to runtimes that can't run
them, and a single overloaded runtime collapses throughput to zero. Auriga is that decision layer.

It runs as a standalone service (its own repo, its own process) so the routing policy — lane maps,
capability rules, capacity caps, human-vs-agent filtering — can evolve, be tested, and be swapped
independently of the agents it dispatches to. Auriga only ever **assigns** and **re-runs** work and
advances issue status from verifiable board facts; it never deletes or cancels. The routing decisions
themselves are pure, deterministic, and unit-tested against mocked board state.

## Architecture

```mermaid
flowchart TB
    subgraph board["Multica board (substrate)"]
        todos["unassigned todos"]
        inprog["in_progress"]
        inrev["in_review"]
    end

    subgraph auriga["Auriga router (this repo)"]
        direction TB
        scan["scan cycle\n(auriga-router.mjs)"]
        subgraph core["core.mjs — pure decision logic (unit-tested)"]
            filt["filter pool\nsmoke/scratch · human-todo · project scope"]
            hive["isHiveStory?\ncapability detection"]
            cap["capacity gate\nper-agent · per-runtime · per-cycle caps"]
            sel["selectAssignments"]
            sm["state-machine\ncompletions · verified-done · zombies"]
        end
        lock["single-instance pidfile lock"]
    end

    subgraph lanes["Agent lanes (dispatch targets)"]
        claudehive["HIVE_LANE\nClaude + plugin-hive\n(execute/review/test)"]
        codex["Codex / Opencode lanes\n(non-hive stories)"]
    end

    todos --> scan --> filt --> hive --> cap --> sel
    inprog --> sm
    inrev --> sm
    sel -->|hive story| claudehive
    sel -->|other| codex
    sm -->|run done| inrev
    sm -->|"linked PR merged\n(Multica issue-PR link via core-api;\nno GitHub polling)"| board
    lock -.guards.- scan
```

**Internally**, each cycle the router: scans the configured Multica projects → recovers zombies
(stale/failed in-progress issues) → advances issue status from board facts alone (a done run →
`in_review`; a *merged* PR linked to the issue on the board → `done`) → selects a small batch of unassigned todos → routes each by
capability and project lane, respecting caps → assigns and verifies a run actually started
(re-running to force-enqueue if not) → logs → sleeps. A pidfile keeps exactly one router alive.
See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full component/flow diagram and repo
layout.

All board reads and writes go through Pantheon's `core-api` (the `pantheon-v2-l2` adapter); the
router never calls Multica or GitHub directly, and it no longer polls GitHub for repos or PRs
(removed in PANT-717, GitHub [#194](https://github.com/mdostal/auriga/issues/194)).

**In Pantheon**, Auriga sits between the board and the agents. Work is planned upstream (Minerva),
lands on the Multica board, and Auriga drains it to the swarm.

## How it fits

Auriga is one plugin god bound into the [pantheon-v2](https://github.com/mdostal/pantheon-v2) host —
every god owns its own repo. It routes work across the
[Multica](https://github.com/firefly-events/multica) board (the ticket/state substrate) and dispatches
hive-authored stories to lanes running [plugin-hive](https://firefly-events.github.io/plugin-hive/)
(the `/hive:execute · review · test` SDLC workflow) — Codex/Opencode lanes have no plugin-hive install,
so capability-aware routing keeps those stories on Claude+hive lanes.

Sibling gods it works alongside: **Minerva** (planning — produces the stories Auriga routes),
**Heimdall** (lane gateway / token routing), **Hellsing** (zombie/worker reaping), **Consus**
(ideation → sign-off), and **Argus** (observability).

## Redeploying a live pantheon-v2 instance

A pantheon-v2 deployment builds every `auriga`/`auriga-<tenant_id>` compose service's
image from a plain git checkout of this repo at `${AURIGA_LOCAL_PATH:-./plugins/auriga}`
(see [`src/router/lib/adapters/pantheon-v2-l2/README.md`](src/router/lib/adapters/pantheon-v2-l2/README.md)
for the fuller integration story). Nothing rebuilds that image automatically when this
repo's `main` gets a new commit — a merged fix sitting unreachable in a stale running
container is a real incident that has already happened once (see
[#76](https://github.com/mdostal/auriga/issues/76) and the redeploy-mechanism follow-up,
[#78](https://github.com/mdostal/auriga/issues/78)).

**Automatic (recommended):** in the `plugins/auriga` checkout on the deploy host (not a
standalone dev clone — this hook is a documented no-op anywhere else), run once:

```sh
git config core.hooksPath install/lib/git-hooks
```

From then on, every `git pull` that lands a merge on that checkout's `main` fires
[`install/lib/git-hooks/post-merge`](install/lib/git-hooks/post-merge), which discovers
every live `auriga*` compose service (`docker compose config --services`, so it needs no
knowledge of which tenants exist) and hands them to pantheon-v2's own
[`bin/pantheon-redeploy`](https://github.com/mdostal/pantheon-v2/blob/main/bin/pantheon-redeploy)
— the same build/force-recreate/health-check script pantheon-v2's own `main` uses for
itself. This hook contains no redeploy logic of its own; it only decides when and for
which services that script should run.

**Manual:** from the pantheon-v2 deployment root, after pulling the new Auriga code:

```sh
cd plugins/auriga && git pull && cd ../..
bin/pantheon-redeploy $(docker compose config --services | grep -E '^auriga(-|$)')
```

## Quickstart

The live router lives in [`src/router/`](src/router/) (Node 24+, no dependencies):

```sh
cd src/router

npm test           # run the pure-logic unit suite (node --test)

npm run dry        # one cycle, compute + log decisions, assign NOTHING (--once --dry-run)
npm run once       # one real cycle then exit (--once)

# supervised: keep exactly ONE detached router alive, restart on death
./supervisor.sh    # POSIX sh; node from PATH; JSONL to stdout
```

Flags on `auriga-router.mjs`: `--once`, `--dry-run`, `--max-assign N`, `--no-zombie`.
Env overrides: `AURIGA_PER_CYCLE_TOTAL`, `AURIGA_PER_CYCLE_PER_AGENT`,
`AURIGA_SWEEP_SECONDS` / `AURIGA_SWEEP_ENABLED` (safety sweep, see [`docs/TIMERS.md`](docs/TIMERS.md)),
`AURIGA_EVENTS_*` (core-api event triggers), `AURIGA_PIDFILE`, `AURIGA_LOG` (unset = JSONL to stdout), `AURIGA_HEARTBEAT_FILE`. Each cycle
ends with a `cycle_summary` event and a heartbeat write; `bin/healthcheck.mjs` is the container
healthcheck (see [`src/router/README.md`](src/router/README.md#observability)). Lane maps, agent IDs, and caps live in
[`src/router/lib/config.mjs`](src/router/lib/config.mjs). See
[`src/router/README.md`](src/router/README.md) for state-machine and human-queue details.

`cycle()` no longer talks to Multica directly — it goes through the `backlogAdapter` /
`spawnAdapter` boundary in [`src/router/lib/adapters/`](src/router/lib/adapters/). The live
router is wired to the `pantheon-v2-l2` adapter: the production HTTP adapter to Pantheon's own
`core-api`, and the only sanctioned path from Auriga to Pantheon. The directory also holds the
typed contracts, the older Multica-CLI-backed implementations (a port of the former
`lib/multica.mjs`, no longer used by the router cycle), and an in-memory stub used by tests. See
that directory's `README.md` and
[`pantheon-v2-l2/README.md`](src/router/lib/adapters/pantheon-v2-l2/README.md).

Alongside the router, [`src/server/`](src/server/) is a small read-only `node:http` JSON API
over this repo's own `.pHive/` state (epics, stories, activity — see `src/server/lib/read.mjs`),
and [`src/ui/`](src/ui/) is the Vite + Tailwind + shadcn/ui operator dashboard it serves —
together, a local, read-only web view onto the same planning/audit data the router itself acts
on. Neither package is a dependency of the router; each has its own `package.json` and `npm test`.

## Status

**WIP — live on the hive.** The `src/router/` auto-router runs live, draining the aligned Multica
projects through Pantheon's `core-api`. Capability-aware routing, pure-code state-machine
transitions, the review squad, and orchestrator hand-up are merged on `dev`; the root `npm test`
suite runs 760+ tests (650+ of them router tests). The older TypeScript routing-engine snapshot
recovered from `pantheon-orchestrator` sits in [`src/engine/`](src/engine/) as reference material
only. It is not wired into the router, and the `feat/routing-engine` branch it came from is
abandoned. See [docs/VISION.md](docs/VISION.md) for the trajectory and where to jump in.

> Note: `mdostal/pantheon-orchestrator` is **LEGACY** — Auriga code that used to live there has been
> moved into this repo.

## Contributing

Contributions are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) for the dev loop, ground rules,
and good-first-contribution ideas. Auriga is [MIT licensed](LICENSE).

## Support

If Auriga is useful to you, consider supporting the project via the **Sponsor** button on this
repo (GitHub Sponsors / Buy Me a Coffee — see [.github/FUNDING.yml](.github/FUNDING.yml)). Bug
reports, docs fixes, and PRs are just as welcome as funding.
