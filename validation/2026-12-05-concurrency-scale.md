# ContextOS concurrency and scale validation (roadmap item 10, v1.4)

Measured on 2026-12-05 against `main` at `2df1785` (package 1.3.1) plus the two small fixes in this
change. Reproduce with `npm run build && npm run bench:scale -- --help`
([`scripts/bench/concurrency-scale.mjs`](../scripts/bench/concurrency-scale.mjs)). The benchmark is opt-in;
it is not part of `vitest run` or CI.

Raw results: [`2026-12-05-concurrency-scale/`](2026-12-05-concurrency-scale/) (paths and user names redacted).

## Summary

| Question                                    | Result                                                                                                                                                                                                                                                                             |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lost or duplicated writes under concurrency | **None.** 16,159 acknowledged `ctx_remember` / `ctx_link` writes over 28 runs (8 to 128 sessions): 0 lost, 0 duplicated, 0 persisted-despite-error, `PRAGMA integrity_check` ok every run. Identical writes raced by up to 32 sessions collapsed to exactly one row.               |
| SQLite busy/lock errors reaching clients    | **0** (also 0 in the daemon log).                                                                                                                                                                                                                                                  |
| Throughput ceiling                          | The daemon is single-threaded and saturates one core. A 77-checkout group sustains **about 6 to 9 operations/s** (view-scoped mix), almost independent of session count; an 8-repo group sustains about 14 to 42 ops/s. Latency therefore grows linearly with concurrent sessions. |
| Initial indexing                            | 60 repos + 17 worktrees (7,003 files, 70,401 chunks): **138 s serial, 47 s with 4 parallel `repo add`**, no failures, ≤ 338 MiB peak RSS per process, 209 MB on disk.                                                                                                              |
| Incremental reindex                         | Live (watched) edit to searchable: **p50 0.8 s (8 repos), 1.6 s (32 repos)**; catch-up for edits in all 60 repos after downtime: 17 s after 60 sessions connect.                                                                                                                   |
| Bugs                                        | One fixed (concurrent first use failed up to 31% of launches). Four larger issues are listed below, unfixed.                                                                                                                                                                       |

## Machine and conditions

|              |                                                                                                                                                                                 |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hardware     | Apple M4 laptop, 10 logical CPUs, 16 GiB RAM, local SSD                                                                                                                         |
| OS / runtime | macOS (Darwin 25.6.0, arm64), Node v22.21.1                                                                                                                                     |
| Embeddings   | Disabled (`CONTEXTOS_EMBEDDINGS=0`); retrieval is keyword/graph only                                                                                                            |
| Network      | None. Corpus is generated locally from a seeded PRNG; the child processes' `fetch` is stubbed so the advisory update check cannot reach the network                             |
| Isolation    | Every run uses a throw-away `HOME` (the data directory is `os.homedir()/.contextos`), blank client-config env vars, and its own daemon. The real `~/.contextos` is never opened |

**The machine was shared with other agents, so load varied.** One-minute load average at the start of
each measured run: index run 2.7 to 3.7 (clean); view-scoped stdio run 2.2 to 3.7; mixed stdio run 4 to 7
at the start of sessions and 16 to 28 during setup; socket run 3 to 29, with a spike to 77 during its
indexing step. The socket run's 32-session and indexing numbers are therefore noisy and are reported but
not used for limits; the indexing figures below come from a separate clean run. Every session level was
repeated (3 runs on stdio, 2 on socket) and the median run is shown with the throughput range.

## Method

- **Corpus.** 60 synthetic repositories (seed 42). File counts are log-normal (median target 40, clamped
  6 to 1,200): realised min 8, p50 33, p90 207, max 525 files. Mix of TypeScript with cross-file imports
  (68%), Python, Markdown and JSON. 17 of the 60 repos also have 1 to 2 linked git worktrees, giving
  **77 checkouts, 7,003 indexed files (4,971 in the main checkouts), 5.5 MB of source** in the main
  checkouts. No public repositories are cloned, so no network is needed.
- **Sessions.** N real MCP sessions against one workspace daemon, each a closed loop with no think time
  (a deliberately harsh load). Two transports: `stdio` launches real `contextos serve` processes (the
  production path: handshake proxy + backend per session) and `socket` speaks the daemon's socket
  protocol directly so 64/128 sessions are possible. Sessions are spread round-robin over the repos. The
  operation mix is 2 reads : 1 `ctx_remember` : 1 `ctx_link`; `ctx_remember` rotates view/project/group
  scope. In the "mixed" run every sixth operation that lands on a read slot is a group-wide `get_context` (`all_repos`); the
  "view-scoped" runs have none.
- **Exactly-once check.** Each write carries a unique marker. After the sessions close, `graph.db` is read
  directly and every acknowledged marker must be present exactly once; markers of failed calls must be
  absent. A separate contention test has up to 32 sessions write the _same_ 5 facts and 5 links at once.
- **Stale generations.** `ctx_link` carries the optimistic `expected_generations`. Rejections with
  "Evidence generation changed" are counted as rejected operations and retried once after refreshing the
  generation; they are not errors in the lost-write check.
- **Indexing.** `contextos repo add --no-integrations` per repo (serial, then 4 in parallel), each under
  `/usr/bin/time -l` for peak RSS; disk size is the whole isolated `.contextos` tree.
- **Incremental.** Live: sessions are connected to K repos, 3 files in each are edited at once, and the
  time until the marker is in the view's index is polled every 50 ms (then confirmed through `get_context`).
  Catch-up: daemon stopped, 3 files edited in every repo (plus worktrees), then one session per repo connects.

## Results

### 1. Concurrent sessions

Median run of each level. Latencies are milliseconds for successful calls, all operation types together.
"Rejected" are operations that returned an error (for the stale-generation case they were retried and the
retry succeeded).

**View-scoped mix, 60 repos / 77 checkouts, stdio (real `serve` proxies)**

| Sessions | Throughput ops/s (range) | p50 / p95 / p99 ms    | Rejected ops (3 runs)                      | Busy/lock errors | Lost / duplicated | Peak RSS daemon + proxies | Daemon CPU |
| -------- | ------------------------ | --------------------- | ------------------------------------------ | ---------------- | ----------------- | ------------------------- | ---------- |
| 8        | 8.6 (6.2 to 8.8)         | 921 / 1,164 / 1,972   | 8 stale-generation, first run only / 0 / 0 | 0                | 0 / 0 of 720      | 710 MiB                   | 97%        |
| 16       | 6.8 (6.8 to 6.9)         | 2,310 / 3,300 / 3,901 | 0 / 0 / 0                                  | 0                | 0 / 0 of 1,440    | 1,225 MiB                 | 101%       |
| 32       | 7.1 (6.4 to 7.5)         | 4,370 / 6,075 / 8,834 | 0 / 0 / 0                                  | 0                | 0 / 0 of 2,880    | 2,196 MiB                 | 103%       |

**Same, direct socket transport (daemon only; noisy, see conditions)**

| Sessions | Throughput ops/s (range) | p50 / p95 / p99 ms        | Rejected ops (2 runs)              | Busy/lock errors | Lost / duplicated | Peak RSS daemon | Daemon CPU |
| -------- | ------------------------ | ------------------------- | ---------------------------------- | ---------------- | ----------------- | --------------- | ---------- |
| 32       | 3.0 (3.0 to 5.4)         | 6,552 / 24,366 / 28,426   | 0 / 0                              | 0                | 0 / 0 of 640      | 372 MiB         | 75%        |
| 64       | 5.8 (5.8 to 6.3)         | 10,973 / 14,243 / 14,924  | 0 / 0                              | 0                | 0 / 0 of 1,280    | 554 MiB         | 103%       |
| 128      | 3.5 (3.5 to 3.5)         | 24,011 / 82,852 / 101,854 | 117 and 62 client timeouts (120 s) | 0                | 0 / 0 of 2,560    | 601 MiB         | 89%        |

At 128 sessions every client timeout was a client-side 120 s wait; the writes that did complete were all
present exactly once, and the timed-out writes were not left half-applied.

**Mixed run with group-wide reads (about 8% of operations), stdio**

| Sessions | Throughput ops/s (range) | p50 / p95 / p99 ms      | Group-wide `get_context` p50 | `ctx_remember` p50 | Lost / duplicated |
| -------- | ------------------------ | ----------------------- | ---------------------------- | ------------------ | ----------------- |
| 8        | 3.7 (3.0 to 4.3)         | 1,292 / 6,025 / 17,939  | 10,295                       | 1,182              | 0 / 0 of 719      |
| 16       | 4.1 (4.1 to 4.2)         | 2,078 / 13,309 / 23,569 | 14,104                       | 2,015              | 0 / 0 of 1,440    |
| 32       | 2.8 (2.7 to 3.2)         | 5,457 / 47,131 / 66,718 | 49,872                       | 5,266              | 0 / 0 of 2,880    |

Group-wide reads are about 8% of operations yet cut throughput by more than half and add up to about 30% to write latency,
because they occupy the daemon's only thread.

**Small group for contrast (8 repos, 10 checkouts, stdio, view-scoped)**

| Sessions | Throughput ops/s (2 runs) | p50 / p95 / p99 ms (2 runs)                     |
| -------- | ------------------------- | ----------------------------------------------- |
| 8        | 41.8, 32.7                | 162 / 316 / 1,188 and 207 / 335 / 1,740         |
| 32       | 21.5, 13.9                | 1,296 / 2,851 / 7,023 and 2,043 / 4,232 / 8,957 |

Per-operation cost therefore rises about five-fold between an 8-repo and a 60-repo group.

**Where the time goes.** A CPU profile of the daemon during an 8-session view-scoped run (60 repos): of 31 s
of busy CPU, about 18 s (58%) is `fs.realpathSync` / `lstat` called from `WorkspaceRegistry.project()`
→ `canonical()` for every registered checkout on every `views()`, `worktrees()` and `reconcileProjects()`
call. Each tool call pays a synchronous filesystem walk proportional to group size on the daemon's event
loop. This is the main scale limit (see larger issues).

**Cold-start stampede (first use after install, upgrade or registering projects).** N sessions start at
once while first-use setup is pending; each makes one `get_context`.

| Sessions (8-repo group, 3 attempts each) | Failed before fix   | Failed after fix |
| ---------------------------------------- | ------------------- | ---------------- |
| 8                                        | 3, 1, 0             | 0, 0, 0          |
| 16                                       | 4, 2, 5             | 0, 0, 0          |
| 32                                       | 10, 7, 8            | 0, 0, 0          |
| **Total**                                | **40 of 168 (24%)** | **0 of 168**     |

Before the fix, 34 of the 40 failures were `Another ContextOS upgrade is already in progress` (the rest
were its sibling, `upgrade lock ... is unreadable`). On the 60-repo group, with the fix, setup itself takes
about 35 s (see section 2) and serialises the sessions behind it, so some first calls time out
(`MCP error -32001: Request timed out`): 0 of 32 at 8 and 16 sessions, 5, 22 and 6 of 32 at 32 sessions in
the clean run, and 32 of 32 in two attempts under heavy load. Those sessions recover on retry.

### 2. Initial indexing

Clean run (one-minute load 2.7 to 5.6).

|                                  | Serial (`repo add` one at a time) | 4 in parallel      |
| -------------------------------- | --------------------------------- | ------------------ |
| Repos / checkouts                | 60 / 77                           | 60 / 77            |
| Files / chunks indexed           | 7,003 / 70,401                    | 7,003 / 70,401     |
| Wall time                        | 138.4 s                           | 47.4 s             |
| Throughput                       | 50.6 files/s                      | 147.9 files/s      |
| Per-repo wall p50 / p95 / max    | 2.1 / 3.0 / 6.5 s                 | 2.7 / 4.6 / 11.8 s |
| Peak RSS per process (p50 / max) | 233 / 334 MiB                     | 231 / 338 MiB      |
| Failed `repo add` / failed files | 0 / 0                             | 0 / 0              |
| On-disk size                     | 208.9 MB                          | 209.1 MB           |

- Disk is about 29.8 KB per indexed file and about 38 times the 5.5 MB of source in the main checkouts
  (the figure covers all 77 checkouts, so the ratio is approximate).
- Per-repo time is dominated by about 2 s of fixed process start and registration; the largest repo (525
  files) took 6.5 s.
- The first CLI use after registering the 77 checkouts runs first-use setup for all of them: 34.7 s, 401 MiB.
- Parallel `repo add` was safe (no registry busy errors) and gave 2.9 times the throughput.

### 3. Incremental reindex

| Scenario                                                                                                            | Result                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Live, 8 connected repos, 3 files each (24 edits)                                                                    | edit to indexed p50 794 ms, p95 1,054 ms; 24 of 24 retrievable via `get_context`; daemon peak RSS 475 MiB                                           |
| Live, 32 connected repos, 3 files each (96 edits)                                                                   | p50 1,596 ms, p95 2,426 ms, max 2,481 ms; 96 of 96 retrievable; daemon peak RSS 682 MiB                                                             |
| Catch-up: 197 files edited across all 60 repos and 17 worktrees while the daemon was down, then 60 sessions connect | connect 7.7 s; the edit in every repo indexed by 17.2 s (per repo p50 11.8 s, p95 16.1 s); 60 of 60 present; daemon peak RSS 894 MiB, mean CPU 131% |

The runtime only watches the checkouts that connected sessions use (`refreshWatchers`, from reading the
source); edits in other repositories are picked up when a session next connects to them, by hashing every
file of that repository.

## Observed limits and recommended maximums

These are measurements on the machine above under the closed-loop, no-think-time load; real agents idle
between calls, so real capacity is higher. Treat the numbers as ceilings for planning, not as guarantees.

| Dimension                                     | Observed                                                                                                                            | Recommended maximum                                                                                                                                                                                            |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Data integrity under concurrency              | No lost, duplicated or half-applied writes up to 128 sessions                                                                       | No limit found                                                                                                                                                                                                 |
| Sessions per workspace daemon (60-repo group) | Throughput flat near 7 ops/s from 8 to 64 sessions; p95 about 3.3 s at 16 and 6.1 s at 32 (stdio); 128 sessions hit client timeouts | **16** for interactive latency, **32** as a hard cap; do not rely on 64 or more                                                                                                                                |
| Sessions per daemon (8-repo group)            | 8 sessions: p50 about 0.2 s; 32 sessions: p50 1.3 to 2.0 s                                                                          | 32                                                                                                                                                                                                             |
| Group size                                    | Per-call cost grew about 5 times from 8 to 60 repos                                                                                 | **20 projects or fewer** per group for sub-second calls (extrapolated from two points; the registry fix below removed the per-checkout filesystem walk but group-wide retrieval is still linear in group size) |
| Group-wide retrieval (`all_repos`)            | p50 10 to 50 s at 8 to 32 sessions on 77 checkouts; halves overall throughput                                                       | Avoid on groups above 20 checkouts, or keep to a few concurrent callers                                                                                                                                        |
| Memory                                        | Daemon 370 to 890 MiB; about 50 MiB per stdio session (two Node processes); 2.2 GiB total at 32 stdio sessions                      | Budget about 1 GiB plus 50 MiB per stdio session                                                                                                                                                               |
| Initial indexing                              | 51 files/s serial, 148 files/s with 4 in parallel; ≤ 338 MiB per process                                                            | Use up to 4 parallel `repo add`; budget about 30 KB of disk per file                                                                                                                                           |
| Live incremental reindex                      | p95 2.4 s with 32 connected repos                                                                                                   | No limit found at 32 watched repos                                                                                                                                                                             |
| Cold start of many sessions                   | 24% launch failures before the fix; 0% after on 8 repos; timeouts on 60 repos                                                       | Run any CLI command (for example `contextos status`) once after install or registering projects, before starting many sessions at once                                                                         |

## Bugs

### Fixed in this change

**Concurrent first-use launches failed with an upgrade-lock error.** `upgradeExistingProjects`, which every
`serve`, `query`, `watch`, `reindex` and `status` runs, checked that no upgrade was running and then
created the exclusive lock. Sessions that lost that race exited with
`Another ContextOS upgrade is already in progress`, and the proxy surfaced it on the first tool call as
`ContextOS daemon unavailable ... retry the tool call`. A second cause: `waitForUpgradeToFinish` measured
its 300 ms "unreadable lock" grace period from the start of the wait, so a waiter that saw one holder
release and the next holder's lock still empty failed with `upgrade lock ... is unreadable`. Now a loser
waits for the winner and re-checks, and the unreadable grace period runs from when the lock first becomes
unreadable. Regression tests: `tests/cli/installation-setup.test.ts` (six concurrent launches, exactly one
performs the setup) and `tests/core/updater/upgrade-lock.test.ts` (briefly unreadable successive holders).
Both fail without the fix.

### Larger issues, not fixed here

1. **Every call walks the whole group with synchronous `realpathSync`.** About 58% of daemon CPU in the
   profile. **Fixed in the follow-up below** (`WorkspaceRegistry.project()` resolved the selector's real path once per
   registered project; it now resolves it at most once per call, and not at all for IDs and names).
2. **No fairness or backpressure on the single event loop.** One group-wide `get_context` blocks every
   other session's reads and writes for seconds; at 128 sessions clients time out rather than being refused.
   **Partly addressed in the follow-up below** (round-robin admission and bounded queues). A single synchronous
   retrieval over many checkouts still occupies the loop until it finishes.
3. **First-use setup is O(checkouts) and holds the global upgrade lock.** _(Fixed in the second follow-up below; the text here is the original finding.)_ 35 s for 77 checkouts. Other
   sessions wait behind it and can hit the proxy's request timeout. During this work a first-use process
   killed mid-setup (during harness teardown) was seen to leave `upgrade.lock` behind once; every later
   command then refused to run until the file was removed by hand. This was observed once and not
   reproduced under a controlled kill, so treat it as a lead rather than a confirmed defect. Releasing the
   lock on SIGTERM and stdin close would be the fix to evaluate.
4. **Only connected sessions' checkouts are watched.** By design, but it means incremental freshness for
   the rest of a group depends on a session connecting, and the catch-up cost is a hash of every file.

Also noted, not bugs: `serve` makes an advisory npm-registry request on start (bounded; the benchmark stubs
it); the first `ctx_link` after a daemon (re)start can be rejected once with a stale generation while views
reconcile, which is the designed optimistic-concurrency behaviour.

## Follow-up: realpath walk and call fairness (roadmap item 10 follow-up)

Same harness, reduced size so it finishes in minutes: `npm run bench:scale -- --phases sessions --repos 30
--worktrees 8 --clients 8,16 --ops 20 --repeats 1` (30 repositories, 43 checkouts, stdio, group-wide read on every sixth
read slot, one run per level). Before is `main` at `3af90a3`; after adds the changes below. Raw results:
[`2026-12-05-concurrency-scale-followup/`](2026-12-05-concurrency-scale-followup/). The machine was shared with other
agents (one-minute load 6.8 at the end of the before run, 4.2 after), so a single run's latencies carry noise of tens of
percent.

### What changed

- **`WorkspaceRegistry.project()`** compared every registered project's root against `canonical(selector)`, which
  evaluated a synchronous `realpathSync` per project, and `views()`, `worktrees()` and `reconcileProjects()` call it for
  every project. It keeps the original precedence (each project, in order, against ID, name and path) but resolves the selector's real path lazily, at most once per call.
  No path is remembered between calls, so there is nothing to invalidate: a checkout that is moved, deleted or replaced by
  a symlink is resolved from the filesystem as it is at the time of the call, exactly as before. (A cross-call cache keyed
  by path would need invalidation on registry revisions and watcher events and could resolve a moved checkout to the wrong
  project for as long as it was stale; the per-call form removes the cost without that risk.)
- **`src/mcp/call-scheduler.ts`** admits tool calls through a per-session FIFO queue served round-robin across sessions,
  with at most 4 calls in flight (`CONTEXTOS_MAX_CONCURRENT_CALLS`) and at most 1 per session (`CONTEXTOS_MAX_INFLIGHT_CALLS_PER_SESSION`), so one session cannot burst every slot. Queued calls are dropped when their request is cancelled or their client disconnects. Backpressure is explicit: a session with more than 16
  calls waiting (`CONTEXTOS_MAX_QUEUED_CALLS_PER_SESSION`) or a daemon with more than 256 waiting
  (`CONTEXTOS_MAX_QUEUED_CALLS`) refuses the call at once with `ContextOS is busy: ...` instead of letting it wait
  until the client times out.

### Profile of the daemon (8 sessions, same load)

|                                           | Before         | After                                                                          |
| ----------------------------------------- | -------------- | ------------------------------------------------------------------------------ |
| Daemon busy CPU (non-idle)                | 24.6 s         | 23.7 s                                                                         |
| `WorkspaceRegistry.project()` (inclusive) | 5.86 s (23.8%) | not among the top 45 frames                                                    |
| `fs.realpathSync` (inclusive)             | 5.68 s (23.1%) | 1.28 s (5.4%); remaining callers are the indexer and runtime, not the registry |
| `lstat` self                              | 2.95 s         | 0.95 s                                                                         |
| `findByFileStem` (group-wide retrieval)   | 7.5 s (30%)    | 7.9 s (33%)                                                                    |

At 60 repositories the original profile put the walk at 58% of busy CPU; at this reduced size it was 23%, which is
consistent with a cost that grows with the number of checkouts.

### Throughput and latency

| Sessions | Throughput ops/s (before / after) | p50 / p95 ms before | p50 / p95 ms after | Group-wide read p50 ms (before / after) | Lost / duplicated / failed |
| -------- | --------------------------------- | ------------------- | ------------------ | --------------------------------------- | -------------------------- |
| 8        | 7.3 / 6.0                         | 495 / 5,465         | 522 / 5,872        | 5,465 / 5,872                           | 0 / 0 / 0 both runs        |
| 16       | 7.5 / 8.1                         | 992 / 8,999         | 671 / 9,199        | 8,999 / 8,244                           | 0 / 0 / 0 both runs        |

**These numbers do not show a measurable end-to-end gain.** The profile shows daemon busy CPU falling only from 24.6 s to 23.7 s (about 4%), which is
smaller than the run-to-run noise on this shared machine, and with only a handful of group-wide reads per run the
latency percentiles are dominated by those reads. Treat the profile, not the throughput table, as the evidence for the
registry fix. The rest of the per-call cost is group-wide retrieval itself (`findByFileStem` runs a `LIKE` scan of each
checkout's file index), which is unchanged and is now the largest single item.

### What is still open

- A group-wide `get_context` is one synchronous retrieval over every checkout and still occupies the event loop until it
  finishes; the scheduler orders and bounds calls but cannot preempt a running one. Yield points inside retrieval need
  that code path made asynchronous and were not attempted here.
- The benchmark's closed loop never has more than one call outstanding per session, so it does not reach the queue limits;
  backpressure is covered by unit tests (`tests/mcp/call-scheduler.test.ts`), not measured under overload.
- First-use setup still held the global upgrade lock for time proportional to the number of checkouts (item 3 above); fixed in the second follow-up.

## Second follow-up: first-use setup no longer holds the global lock (roadmap item 10)

`upgradeExistingProjects` used to do all of first-use setup (stop daemons, reconcile the registry, refresh each
checkout's instruction/config files, optional indexing) inside the global `upgrade.lock`. Every other session's
`serve`, `query` and daemon start waits for that lock, so one session's first use blocked all others.

Measured with `npm run build && node scripts/bench/first-use-lock.mjs --checkouts <n> --sessions 4`
([`scripts/bench/first-use-lock.mjs`](../scripts/bench/first-use-lock.mjs), opt-in): n synthetic git checkouts already
registered under a throw-away HOME, four processes calling first-use setup at once, the lock file polled every 2 ms.
Lock hold is the longest time `upgrade.lock` existed; session time is the slowest of the four.

| Checkouts | Lock hold before | Lock hold after | Slowest session before | Slowest session after |
| --------- | ---------------- | --------------- | ---------------------- | --------------------- |
| 10        | 2,789 ms         | 5 ms            | 2,890 ms               | 1,095 ms              |
| 40        | 14,739 ms        | 10 ms           | 14,863 ms              | 5,334 ms              |
| 77        | 29,340 ms        | 34 ms           | 29,474 ms              | 7,738 ms              |

(One run per row on a shared laptop; treat single digits of milliseconds as noise.) The hold used to grow by about
0.38 s per checkout. It is now dominated by opening the registry and checking each checkout's registration. The benchmark pre-registers all 77 checkouts, so registering a missing checkout (which runs Git discovery under the lock) is not part of the 34 ms; the 2 ms lock polling also quantises very short holds.

**What changed.** Under the lock: stop old daemons (a pid-file check per checkout) and register checkouts that are not
yet in the registry. Outside it, per checkout: re-read that project's worktrees from Git (`reconcile(projectId)`, which
was 2.4 s of the 2.5 s single-session hold at 40 checkouts when run once for the whole registry), refresh instruction and
MCP config files, and index if requested. Each project is claimed with a short-lived lease keyed by project, because the work reconciles and refreshes every worktree of the project
(`~/.contextos/setup-leases/`), so concurrent sessions split the work instead of repeating it, and completion is merged
into `installation-setup.json` under a small lease with an atomic rename. All of that work is idempotent, so the lease is
an optimisation: a lease whose owner died is reclaimed, and reclaiming renames the dead lease to a private tombstone and verifies its owner token before deleting it, so two reclaimers yield exactly one owner and the completion-record lease stays mutually exclusive. Instruction and config files are written by temp file and rename, so concurrent writers cannot truncate them.

**Failure behaviour.** The global lock is released on SIGINT, SIGTERM and SIGHUP and at process exit (the earlier
"lock left behind after a kill" lead). A SIGKILL while the lock is held still leaves it, as before, and needs the manual
removal the error message describes; the window is now milliseconds instead of the whole setup. A SIGKILL during
per-checkout work leaves only a dead lease and no completion record, so the next launch redoes that checkout.
Regression tests: `tests/cli/first-use-concurrency.test.ts` (bounded hold and no lock during per-checkout work,
parallel launches doing each checkout once with one registration, live and dead leases, SIGKILL mid-setup recovery,
release on SIGTERM, two worktrees of one project serialised on one lease, eight concurrent reclaimers of a dead lease yielding one owner, no lost completion entries).

**Behaviour change.** A session no longer waits for another session's per-checkout refresh to finish. It returns once
the checkouts it could claim are done, so a checkout claimed by a peer may still be refreshing for a few seconds.
With `contextos setup --index`, indexing now runs without the global lock, so a daemon started by another session
can index the same checkout at the same time (the same situation as running `contextos index` beside a daemon).

## Limitations of this study

- One machine, one OS, synthetic generated repositories of at most 525 files; real repos with large files
  or deep histories were not measured. Embeddings were off, which removes a large CPU consumer.
- Sessions are closed-loop with no think time. Throughput limits are real; latency numbers are pessimistic
  for human-paced agents.
- The shared machine caused noisy runs, called out above; repeats and a separate clean indexing run were
  used where noise mattered. Medians hide a few outliers; ranges are shown for throughput.
- Worktree views are exercised during indexing and catch-up edits, but not as session targets.
- The 60-repo cold-start timeout counts come from only a few attempts under varying load.
