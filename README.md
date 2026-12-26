<p align="center"><img src="assets/logo.png?v=2" alt="Forkline" width="360"></p>

<p align="center"><a href="https://github.com/boothlord/forkline/actions/workflows/ci.yml"><img src="https://github.com/boothlord/forkline/actions/workflows/ci.yml/badge.svg" alt="CI"></a></p>

Git for a running computer. Forkline is a branching runtime for AI agents
built on [Virtax](https://virtax.dev): it captures a point of a live machine,
forks one branch per strategy from that exact memory state, runs every
strategy inside its own branch, verifies the results, promotes the winner
(it stays alive), and removes the losers with their disks. A kept point can
be rolled back to later.

An agent that is about to do something risky no longer has to bet the whole
machine on one attempt. It can try several futures at once from the same
running state, keep the one that passes verification, and throw the rest
away.

## Why this needs Virtax

Containers and ordinary cloud VMs can restart from an image or restore a
disk snapshot. They cannot copy a computer that is currently running,
process memory included. A Virtax point captures the machine as it is, and
a machine created from that point carries on with the same processes, the
same memory, and the same open state. Forkline is built entirely on that
primitive:

- `machine.capture` takes a point of the live source machine.
- `image.point` plus `machine.create` forks branch machines that resume
  from the point instead of booting fresh.
- `machine.exec` runs strategies and verification inside each branch, no
  SSH needed.
- Per-device egress rules keep branches cut off from the network while
  they experiment. A fork does not inherit the source machine's egress and
  would default to everything allowed, so Forkline sets egress off (or a
  caller-provided policy) at creation and again with `machine.setEgress`
  before any strategy runs.
- `machine.stop` and `machine.remove` with `disks: "all"` delete losing
  branches completely.

The demo proves the memory part, not just the disk part. The workload is a
service with a counter that lives only in process memory. One strategy
kills it, one restarts it (healthy again, but the counter resets to zero),
and one repairs it in place. Verification requires the service to be
healthy **and** the counter to be past its capture-time baseline, so only
the branch that inherited the running memory can win.

## Run the demo

Fake mode needs no cluster. It runs the same `branch()` code against the
SDK's in-memory fake control plane (`virtax/testing`):

```bash
npm install
npm run demo:fake
```

Timings printed in fake mode are fake. They measure an in-memory control
plane on your laptop, not a Virtax cluster.

Real mode runs against your own Virtax cluster. `connect()` reads
`VIRTAX_API` and `VIRTAX_API_KEY` from the environment:

```bash
export VIRTAX_API=<control-node-address>
export VIRTAX_API_KEY=<operator-api-key>
npm run demo:real
```

The demo creates a 512 MiB, 1 CPU machine from
`docker.io/library/python:3.13-alpine` (override with `FORKLINE_IMAGE`),
forks three branches, and leaves the winner, the source, the point, and
the network running for inspection, printing their ids. Branch waves are
capped by `FORKLINE_CONCURRENCY` (default 3); lower it on a small host,
since the source plus the live branches all hold memory at once.

One real run on a single-node Virtax 0.1.21 cluster (a laptop with
3.7 GiB RAM, `FORKLINE_CONCURRENCY=2`, 26 December 2026):

```text
source running a broken service, counter baseline 5
capture 771ms, total 23459ms
destructive-kill  rejected  fork 316ms  service unreachable
restart-service   rejected  fork 398ms  healthy=true counter=1 continuity=false
repair-in-place   winner    fork 193ms  healthy=true counter=6 continuity=true
```

The winner's counter continued past the capture baseline, which only
happens if the branch inherited the source's running memory. The total
includes the demo's own service start and status polling; capture and
fork are the cluster-side numbers. One run on one small host, so treat
the timings as a data point, not a benchmark.

## Use the library

```ts
import { connect } from "virtax";
import { branch, rollback } from "./src/index.js";

const client = await connect();
const result = await branch(
  client,
  sourceMachine,          // a running oci machine
  network,                // network for the branch net devices, or null to reuse the source's
  [
    { name: "aggressive-fix", command: ["sh", "-c", "./fix.sh --force"] },
    { name: "careful-fix", command: ["sh", "-c", "./fix.sh --safe"] },
  ],
  async ({ client, machine }) => {
    const check = await client.machine.exec(machine, ["./healthcheck.sh"]);
    return { ok: check.code === 0, score: check.code === 0 ? 1 : 0 };
  },
  { concurrency: 3, keepPoint: true },
);

if (result.winner) {
  console.log("promoted", result.winner.strategy, result.winner.machine.id);
} else {
  const restored = await rollback(client, result.point, network);
  console.log("rolled back to", restored.id);
}
```

Winner selection: highest verify score wins, a missing score counts as 0,
ties go to the earliest strategy. Strategies run in waves of
`concurrency`; after each wave only the current best branch stays alive,
so at most `concurrency + 1` branch machines exist at once. Every phase
(capture, fork, egress, strategy, verify, cleanup) emits a structured,
hash-chained audit event with timings, available in `result.events` and
live through the `onEvent` option; see Audit ledger below. Cleanup
failures never mask the result; they are collected in
`result.cleanupErrors`.

Options worth knowing:

- `egress`: branch egress policy, default `false` (no egress). Pass
  Virtax egress rules if a strategy legitimately needs the network.
- `promoteEgress`: egress to apply to the winner after promotion. By
  default the winner keeps the branch policy, so it stays cut off until
  you deliberately open it.
- `keepPoint`: keep the captured point for `rollback()`. Default removes
  it after selection.
- `strategyTimeoutSeconds` / `verifyTimeoutSeconds`: per-phase deadlines.
  A timed-out strategy marks its branch `timeout` and the branch is
  removed; other strategies continue.
- `signal`: aborting cleans up every branch created so far and the point
  (unless `keepPoint`), then throws with the cleanup errors attached.

## Nested branching

`branchNested` branches again from the promoted winner, for as many
levels as you give it. Each level captures the previous winner live, so
memory state carries through every level. A level can be a fixed spec or
a factory that receives the previous level's result, which is how the
nested demo sets its level 2 baseline from the level 1 winner's counter:

```ts
import { branchNested } from "./src/index.js";

const result = await branchNested(client, sourceMachine, network, [
  { strategies: firstFixes, verify: verifyCounterPast(5) },
  (previous) => {
    const winnerScore = previous?.outcomes.find(
      (outcome) => outcome.status === "winner",
    )?.score;
    return {
      strategies: secondFixes,
      verify: verifyCounterPast(winnerScore ?? 5),
    };
  },
]);
```

It stops early when a level produces no winner and returns the levels
that ran. Earlier winners stay alive (each is the next level's source);
removing them and any kept points is the caller's job.

The nested demo runs the counter scenario two levels deep. Level 1 is
the demo above (baseline 5, repair-in-place wins at 6). Level 2 forks
the winner and tries to kill it, restart it, or repair it again, with
the baseline now at 6, so only a branch that inherited the winner's
memory a second time can win, past 6:

```bash
npm run demo:nested        # fake, unless VIRTAX_API is set
npm run demo:nested:real   # real cluster, same code path as demo:real
```

Fake mode seeds each fake fork with its source's captured state at both
levels, for the reason stated under Tests; real mode inherits it from
copied memory. One recorded real nested run on the same single-node
Virtax 0.1.21 laptop cluster (3.7 GiB RAM, `FORKLINE_CONCURRENCY=2`,
512 MiB machines, 26 December 2026):

```text
level 1  capture 568ms  total 23175ms  forks 394/354/259ms
         repair-in-place winner, counter 6 from baseline 5
level 2  capture 188ms  total 22640ms  forks 223/289/203ms
         repair-again winner, counter 7 from baseline 6
counter continuity: 5 -> 6 -> 7
audit ledger: 29 events, hash chain verifies (both levels)
```

The counter continued through two captures and two rounds of forks,
which only happens if each level's winner inherited the previous
winner's running memory. Totals include the demo's own service start
and status polling, as above.

## Audit ledger

Every `branch()` call emits structured audit events (capture, fork,
egress, strategy, verify, cleanup, point) and hash-chains them: each
event carries a sequence number, the previous event's hash, and its own
sha256 over the previous hash plus the canonical JSON of its fields.
Editing, dropping, or reordering an event breaks verification from that
point on:

```ts
import { serializeAuditLedger, verifyAuditChain, writeAuditLedger } from "./src/index.js";

const verdict = verifyAuditChain(result.events);
if (!verdict.ok) {
  console.log("ledger broken at", verdict.brokenAt, verdict.reason);
}
await writeAuditLedger(result.events, "forkline-ledger.json");
```

Each level of a nested branch starts its own chain at the genesis hash
and verifies independently. The demos print the verdict after every
result table. This is tamper evidence, not tamper proof: there is no
signing key, so whoever can rewrite the whole file can recompute a
consistent chain. It catches quiet edits to a recorded run, which is
the claim, and no more.

## Rollback, exercised

`rollback(point)` creates a fresh machine from a kept point: the
computer as it was at capture time, memory included, egress off by
default, point left in place for another rollback or removal. The
rollback demo promotes a winner first, then rolls back and checks the
restored machine matches the capture state (broken service, counter
back at the baseline; the status call that observes it increments it,
so it reads baseline + 1):

```bash
npm run demo:rollback        # fake, restored state seeded, labelled
npm run demo:rollback:real   # real cluster, same code path as demo:real
```

The fake mode seeds the restored machine with the capture-time state
for the same reason the other fake modes seed forks, and says so in
its output. One recorded real rollback run on the same laptop cluster
(26 December 2026): capture 662ms, total 23225ms, forks
413/315/267ms, repair-in-place promoted at counter 6, then the
rollback restored the capture state exactly: `healthy=false
counter=6 capture baseline=5 matches-capture=true`. The restored
machine was broken again with the counter back at the baseline, while
the promoted winner kept running.

## Egress proof (opt-in)

Branch egress is off by default and re-applied before strategies run,
but the demos only assert the policy, they do not test it from inside
the branch. With `FORKLINE_PROVE_EGRESS=1`, verify also tries an
outbound HTTP request from inside each branch and requires it to fail;
the detail column gains `egress=blocked`, and a branch that can reach
the internet cannot win:

```bash
FORKLINE_PROVE_EGRESS=1 npm run demo:fake
FORKLINE_PROVE_EGRESS=1 npm run demo:real
```

It is opt-in because on a real cluster each probe can add its timeout
to verify, which matters on a small host. In fake mode the probe
failure is simulated by the harness and labelled as such in code; that
proves the wiring, not the network policy. Only a real run with the
flag on proves egress is actually blocked, and no such run has been
recorded yet.

## Benchmark

`npm run bench` repeats capture plus fork (one trivial strategy through
the full `branch()` path) and reports median, min, and max for both:

```bash
npm run bench                          # fake, timings labelled fake
FORKLINE_BENCH_RUNS=10 npm run bench   # more repetitions
export VIRTAX_API=<control-node-address>
export VIRTAX_API_KEY=<operator-api-key>
npm run bench                          # real cluster, cleans up after itself
```

With no cluster configured the harness runs against the fake control
plane and says so on every line that matters; those numbers measure an
in-memory fake, not Virtax, and are not quoted here. With `VIRTAX_API`
set, the same harness runs against your cluster on a 512 MiB, 1 CPU
source machine and removes everything it creates. One recorded real
benchmark on the same laptop cluster (26 December 2026, 5
repetitions): capture median 170ms, min 142ms, max 593ms; fork
median 227ms, min 227ms, max 293ms. Five repetitions on one small
laptop under whatever load it had; run it on your own cluster for
numbers that mean something on your hardware.

## Tests

```bash
npm test
```

Tests run against `virtax/testing` and cover winner selection, the
all-strategies-fail path with rollback from the kept point, strategy
timeouts, verify throwing, score-based selection across waves, egress
being off inside branches, loser cleanup, nested branching (winner of
winner, counter continuity through both levels, loser cleanup at both
levels), nested branching stopping when a level has no winner, the
hash-chained audit ledger (chain verifies, serialized ledger
round-trips, editing or dropping an event breaks verification),
rollback after promotion restoring the capture state, and the fake
egress probe failing as a labelled simulation.

CI (`.github/workflows/ci.yml`) runs `npm ci`, the build, the tests,
and the fake, nested, and rollback demos on every push and pull
request. It uses no secrets and no real cluster; everything it runs is
fake-mode, so a green badge proves the code path, not a cluster.

One fake-mode caveat, stated plainly: the fake control plane does not copy
guest memory or files when a machine is forked from a point. The demo and
tests therefore seed each fake fork with the service state the source had
at capture time, which is what copied memory would provide on a real
cluster. Everything after seeding (fork, egress, strategy exec, verify,
selection, cleanup) is the real library code path.

## Security notes on forks

A fork is a copy of a running computer, and that cuts both ways:

- Branches share the source's `/etc/machine-id`, SSH host keys, secrets in
  memory and on disk, and any live sessions. Treat every branch as holding
  the source's credentials. Do not fork a machine whose secrets a strategy
  must not see, and rotate identity material inside a promoted winner
  before exposing it.
- Egress does not carry over from the source; a fresh fork defaults to
  everything allowed. Forkline closes this by setting branch egress at
  creation and re-applying it before strategies run, and the winner stays
  on the branch policy unless `promoteEgress` says otherwise.
- Verification is the only thing standing between a destructive strategy
  and promotion. Write verify checks that would catch the damage you care
  about, including state continuity checks like the demo's counter.

## Honest limits

- OCI machines only in v1; EFI machines and points are rejected.
- One net device per branch, named after the source's first net device
  (or `netDevice`). Machines with several nets need the extra devices
  re-added by the caller.
- Forks inherit the source's size; `cpus` and `memory` cannot be changed
  for a machine resumed from a point, so branch size is source size.
- Real-cluster timings so far come from a handful of runs on one small
  laptop (the demo, the nested demo, the rollback demo, and a
  5-repetition benchmark, all 26 December 2026). Capture and fork
  timings in the audit events are measured per run; your numbers will
  differ with machine size and host load. The egress proof has a real
  mode through the same code path, but no real egress-proof run has
  been recorded yet, so egress blocking on a real cluster is asserted
  by policy, not yet proven from inside a branch.
- The audit ledger is tamper-evident, not tamper-proof: no signing key,
  so a full rewrite can recompute a consistent chain.
- The source machine is left running and untouched. Promoting a winner
  does not swap traffic or names; wiring the winner into your system is
  the caller's job.

## Layout

- `src/forkline.ts`: the library (`branch`, `branchNested`, `rollback`,
  `removeMachine`, the hash-chained audit ledger helpers).
- `src/demo.ts`: the demo CLI, fake, real, nested, and rollback modes.
- `src/bench.ts`: the capture+fork benchmark harness, fake or real.
- `src/fake-service.ts`: the demo workload, its Python service scripts for
  real machines, the egress probe command, and the fake exec handler
  that simulates the same CLI.
- `test/forkline.test.ts`: tests against the fake control plane.
- `.github/workflows/ci.yml`: build, tests, and fake demos on push and
  pull request, no secrets, no real cluster.
