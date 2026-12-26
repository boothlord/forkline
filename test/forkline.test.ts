import assert from "node:assert/strict";
import { test } from "node:test";
import { connect, MiB, type Client, type OciMachine } from "virtax";
import { control, type Control } from "virtax/testing";
import {
  AUDIT_GENESIS_HASH,
  branch,
  branchNested,
  decodeOutput,
  rollback,
  serializeAuditLedger,
  verifyAuditChain,
  type Strategy,
  type Verify,
} from "../src/index.js";
import {
  EGRESS_PROBE_COMMAND,
  fakeServiceExec,
  seedServiceState,
  serviceCommand,
  type ServiceState,
} from "../src/fake-service.js";

const BASELINE = 5;

interface Harness {
  cluster: Control;
  client: Client;
  networkId: `net_${string}`;
  source: OciMachine;
  /** Seeds fake forks with the captured state; see fake-service.ts. */
  seedFork: (event: { type: string; machineId?: string }) => void;
  /** Seeds fake forks with an arbitrary captured state (nested levels). */
  seedWith: (
    state: ServiceState,
  ) => (event: { type: string; machineId?: string }) => void;
}

async function harness(t: { after: (fn: () => Promise<void>) => void }): Promise<Harness> {
  const cluster = await control({ exec: fakeServiceExec() });
  const client = await connect({ endpoint: "fake", apiKey: "fake" });
  t.after(async () => {
    await client.close();
    await cluster.close();
  });
  const network = await client.network.create({ name: "test-net" });
  const image = await client.image.oci("docker.io/library/python:3.13-alpine", {
    name: "test-boot",
  });
  const arrival = await client.machine.create(
    {
      name: "test-source",
      from: image,
      cpus: 1,
      memory: MiB(512),
      devices: [client.machine.device.net({ name: "eth0", network, egress: false })],
      command: ["sleep"],
      args: ["3600"],
    },
    { wait: true },
  );
  assert.ok("arrived" in arrival && arrival.arrived.kind === "oci");
  const source = arrival.arrived;
  seedServiceState(cluster, source.id, {
    counter: BASELINE,
    healthy: false,
    mode: "broken",
  });
  return {
    cluster,
    client,
    networkId: network.id,
    source,
    seedFork: (event) => {
      if (event.type === "fork-done" && event.machineId !== undefined) {
        seedServiceState(cluster, event.machineId, {
          counter: BASELINE,
          healthy: false,
          mode: "broken",
        });
      }
    },
    seedWith: (state) => (event) => {
      if (event.type === "fork-done" && event.machineId !== undefined) {
        seedServiceState(cluster, event.machineId, state);
      }
    },
  };
}

function verifyService(
  egressSeen?: Map<string, unknown>,
  baseline: number = BASELINE,
): Verify {
  return async ({ client, machine, strategy }) => {
    if (egressSeen !== undefined) {
      const net = await client.machine.net(machine.id, "eth0");
      egressSeen.set(strategy.name, net.egress);
    }
    const result = await client.machine.exec(machine, serviceCommand("status"), {
      timeout: 10,
    });
    if (result.code !== 0) return { ok: false, detail: "service unreachable" };
    const state = JSON.parse(decodeOutput(result.output)) as ServiceState;
    return {
      ok: state.healthy && state.counter > baseline,
      score: state.counter,
      detail: `healthy=${state.healthy} counter=${state.counter}`,
    };
  };
}

const strategies: Strategy[] = [
  { name: "destructive-kill", command: serviceCommand("kill") },
  { name: "restart-service", command: serviceCommand("restart") },
  { name: "repair-in-place", command: serviceCommand("repair") },
];

test("winner is the branch that kept memory, losers are removed, egress is off", async (t) => {
  const { client, networkId, source, seedFork } = await harness(t);
  const egressSeen = new Map<string, unknown>();
  const result = await branch(client, source, networkId, strategies, verifyService(egressSeen), {
    onEvent: seedFork,
  });

  assert.equal(result.winner?.strategy, "repair-in-place");
  assert.deepEqual(
    result.outcomes.map((outcome) => [outcome.strategy, outcome.status]),
    [
      ["destructive-kill", "rejected"],
      ["restart-service", "rejected"],
      ["repair-in-place", "winner"],
    ],
  );
  assert.deepEqual(result.cleanupErrors, []);
  assert.equal(result.pointKept, false);

  // Every branch ran with egress off, checked from inside verify.
  assert.deepEqual([...egressSeen.values()], [false, false, false]);
  const winnerNet = await client.machine.net(result.winner.machine.id, "eth0");
  assert.equal(winnerNet.egress, false);

  // Only source and winner remain; loser disks went with their machines.
  const machines = await client.machine.list();
  assert.deepEqual(
    machines.map((machine) => machine.id).sort(),
    [source.id, result.winner.machine.id].sort(),
  );

  const types = result.events.map((event) => event.type);
  for (const expected of [
    "capture-done",
    "fork-done",
    "egress-set",
    "strategy-done",
    "verify-done",
    "winner-selected",
    "cleanup-done",
    "point-removed",
  ] as const) {
    assert.ok(types.includes(expected), `missing audit event ${expected}`);
  }
});

test("all strategies fail: no winner, branches cleaned, point rolls back", async (t) => {
  const { cluster, client, networkId, source, seedFork } = await harness(t);
  const result = await branch(
    client,
    source,
    networkId,
    strategies.slice(0, 2),
    verifyService(),
    { keepPoint: true, onEvent: seedFork },
  );

  assert.equal(result.winner, undefined);
  assert.equal(result.pointKept, true);
  assert.ok(result.outcomes.every((outcome) => outcome.status === "rejected"));
  const machines = await client.machine.list();
  assert.deepEqual(
    machines.map((machine) => machine.id),
    [source.id],
  );

  const rolledBack = await rollback(client, result.point, networkId);
  // Fake forks do not inherit guest state; seed what memory copy would give.
  seedServiceState(cluster, rolledBack.id, {
    counter: BASELINE,
    healthy: false,
    mode: "broken",
  });
  const status = await client.machine.exec(rolledBack, serviceCommand("status"));
  const state = JSON.parse(decodeOutput(status.output)) as ServiceState;
  assert.equal(state.counter, BASELINE + 1);
  const net = await client.machine.net(rolledBack.id, "eth0");
  assert.equal(net.egress, false);
});

test("strategy timeout marks the branch and the other strategy still wins", async (t) => {
  const { client, networkId, source, seedFork } = await harness(t);
  const result = await branch(
    client,
    source,
    networkId,
    [
      { name: "hang-forever", command: serviceCommand("hang"), timeoutSeconds: 1 },
      { name: "repair-in-place", command: serviceCommand("repair") },
    ],
    verifyService(),
    { onEvent: seedFork },
  );

  assert.equal(result.winner?.strategy, "repair-in-place");
  const timedOut = result.outcomes.find((outcome) => outcome.strategy === "hang-forever");
  assert.equal(timedOut?.status, "timeout");
  assert.ok(timedOut?.cleanupMs !== undefined);
  const machines = await client.machine.list();
  assert.equal(machines.length, 2);
});

test("verify throwing fails that branch, cleans it up, others continue", async (t) => {
  const { client, networkId, source, seedFork } = await harness(t);
  const verify: Verify = async (context) => {
    if (context.strategy.name === "repair-in-place") {
      throw new Error("verifier exploded");
    }
    return verifyService()(context);
  };
  const result = await branch(
    client,
    source,
    networkId,
    [
      { name: "repair-in-place", command: serviceCommand("repair") },
      { name: "restart-service", command: serviceCommand("restart") },
    ],
    verify,
    { onEvent: seedFork },
  );

  assert.equal(result.winner, undefined);
  const failed = result.outcomes.find((outcome) => outcome.strategy === "repair-in-place");
  assert.equal(failed?.status, "failed");
  assert.match(failed?.detail ?? "", /verifier exploded/);
  const machines = await client.machine.list();
  assert.deepEqual(
    machines.map((machine) => machine.id),
    [source.id],
  );
});

test("highest score wins even when it is not the first passing branch", async (t) => {
  const { client, networkId, source, seedFork } = await harness(t);
  const verify: Verify = async (context) => {
    const verdict = await verifyService()(context);
    if (!verdict.ok) return verdict;
    const bonus = context.strategy.name === "repair-twice" ? 5 : 0;
    return { ...verdict, score: (verdict.score ?? 0) + bonus };
  };
  const result = await branch(
    client,
    source,
    networkId,
    [
      { name: "repair-in-place", command: serviceCommand("repair") },
      { name: "repair-twice", command: serviceCommand("repair") },
    ],
    verify,
    { concurrency: 1, onEvent: seedFork },
  );

  assert.equal(result.winner?.strategy, "repair-twice");
  const machines = await client.machine.list();
  assert.deepEqual(
    machines.map((machine) => machine.id).sort(),
    [source.id, result.winner.machine.id].sort(),
  );
});

const level2Strategies: Strategy[] = [
  { name: "kill-winner", command: serviceCommand("kill") },
  { name: "restart-winner", command: serviceCommand("restart") },
  { name: "repair-again", command: serviceCommand("repair") },
];

test("nested branching: winner of winner, counter carries through both levels", async (t) => {
  const { client, networkId, source, seedFork, seedWith } = await harness(t);
  const result = await branchNested(client, source, networkId, [
    {
      strategies,
      verify: verifyService(),
      options: { onEvent: seedFork },
    },
    (previous) => {
      // Level 2 baseline is the counter the level 1 winner proved it kept.
      const level2Baseline =
        previous?.outcomes.find((outcome) => outcome.status === "winner")?.score ??
        BASELINE;
      return {
        strategies: level2Strategies,
        verify: verifyService(undefined, level2Baseline),
        options: {
          onEvent: seedWith({
            counter: level2Baseline,
            healthy: true,
            mode: "fixed",
          }),
        },
      };
    },
  ]);

  assert.equal(result.levels.length, 2);
  assert.equal(result.winnerDepth, 1);
  assert.equal(result.winner?.strategy, "repair-again");

  const [level1, level2] = result.levels as [
    (typeof result.levels)[number],
    (typeof result.levels)[number],
  ];
  assert.equal(level1.winner?.strategy, "repair-in-place");
  assert.deepEqual(
    level1.outcomes.map((outcome) => [outcome.strategy, outcome.status]),
    [
      ["destructive-kill", "rejected"],
      ["restart-service", "rejected"],
      ["repair-in-place", "winner"],
    ],
  );
  assert.deepEqual(
    level2.outcomes.map((outcome) => [outcome.strategy, outcome.status]),
    [
      ["kill-winner", "rejected"],
      ["restart-winner", "rejected"],
      ["repair-again", "winner"],
    ],
  );

  // Counter continuity through both captures: 5 -> 6 -> 7.
  const level1Score = level1.outcomes.find(
    (outcome) => outcome.status === "winner",
  )?.score;
  const level2Score = level2.outcomes.find(
    (outcome) => outcome.status === "winner",
  )?.score;
  assert.equal(level1Score, BASELINE + 1);
  assert.equal(level2Score, BASELINE + 2);

  assert.deepEqual(level1.cleanupErrors, []);
  assert.deepEqual(level2.cleanupErrors, []);
  assert.equal(level1.pointKept, false);
  assert.equal(level2.pointKept, false);

  // Losers at both levels are gone; source and both winners remain.
  assert.ok(level1.winner !== undefined && level2.winner !== undefined);
  const machines = await client.machine.list();
  assert.deepEqual(
    machines.map((machine) => machine.id).sort(),
    [source.id, level1.winner.machine.id, level2.winner.machine.id].sort(),
  );
  const winnerNet = await client.machine.net(result.winner.machine.id, "eth0");
  assert.equal(winnerNet.egress, false);
});

test("nested branching stops when a level has no winner", async (t) => {
  const { client, networkId, source, seedFork } = await harness(t);
  const result = await branchNested(client, source, networkId, [
    {
      strategies: strategies.slice(0, 2),
      verify: verifyService(),
      options: { onEvent: seedFork },
    },
    { strategies: level2Strategies, verify: verifyService() },
  ]);

  assert.equal(result.levels.length, 1);
  assert.equal(result.winner, undefined);
  assert.equal(result.winnerDepth, undefined);
  const machines = await client.machine.list();
  assert.deepEqual(
    machines.map((machine) => machine.id),
    [source.id],
  );
});

test("audit ledger is hash-chained and tampering breaks verification", async (t) => {
  const { client, networkId, source, seedFork } = await harness(t);
  const result = await branch(client, source, networkId, strategies, verifyService(), {
    onEvent: seedFork,
  });

  assert.ok(result.events.length > 0);
  assert.equal(result.events[0]?.seq, 0);
  assert.equal(result.events[0]?.prevHash, AUDIT_GENESIS_HASH);
  for (let i = 1; i < result.events.length; i += 1) {
    assert.equal(result.events[i]?.seq, i);
    assert.equal(result.events[i]?.prevHash, result.events[i - 1]?.hash);
  }
  assert.deepEqual(verifyAuditChain(result.events), { ok: true });
  assert.deepEqual(verifyAuditChain([]), { ok: true });

  // The serialized ledger round-trips and still verifies.
  const parsed = JSON.parse(serializeAuditLedger(result.events)) as typeof result.events;
  assert.deepEqual(verifyAuditChain(parsed), { ok: true });

  // Editing one event's detail breaks the chain at that event.
  const tampered = result.events.map((event, index) =>
    index === 2 ? { ...event, detail: "forged" } : event,
  );
  const verdict = verifyAuditChain(tampered);
  assert.equal(verdict.ok, false);
  assert.equal(verdict.brokenAt, 2);

  // Dropping an event breaks sequence and linkage.
  const dropped = result.events.filter((_, index) => index !== 1);
  assert.equal(verifyAuditChain(dropped).ok, false);
});

test("rollback after promotion restores the capture state", async (t) => {
  const { cluster, client, networkId, source, seedFork } = await harness(t);
  const result = await branch(client, source, networkId, strategies, verifyService(), {
    keepPoint: true,
    onEvent: seedFork,
  });
  assert.equal(result.winner?.strategy, "repair-in-place");
  assert.equal(result.pointKept, true);
  const winnerScore = result.outcomes.find(
    (outcome) => outcome.status === "winner",
  )?.score;
  assert.equal(winnerScore, BASELINE + 1);

  const restored = await rollback(client, result.point, networkId);
  // Fake forks do not inherit guest state; seed what memory copy would
  // give: the broken service with the counter at the capture baseline.
  seedServiceState(cluster, restored.id, {
    counter: BASELINE,
    healthy: false,
    mode: "broken",
  });
  const status = await client.machine.exec(restored, serviceCommand("status"));
  const state = JSON.parse(decodeOutput(status.output)) as ServiceState;
  // Status increments before reporting, so baseline reads back as +1,
  // and the service is broken again: the capture moment, not the fix.
  assert.equal(state.counter, BASELINE + 1);
  assert.equal(state.healthy, false);
  assert.equal(state.mode, "broken");
  const net = await client.machine.net(restored.id, "eth0");
  assert.equal(net.egress, false);

  // Source, winner, and restored machine coexist; the point is untouched.
  const machines = await client.machine.list();
  assert.deepEqual(
    machines.map((machine) => machine.id).sort(),
    [source.id, result.winner.machine.id, restored.id].sort(),
  );
});

test("fake egress probe fails as a labelled simulation", async () => {
  const exec = fakeServiceExec();
  const ran = await exec(
    { command: EGRESS_PROBE_COMMAND } as Parameters<typeof exec>[0],
    new Map(),
  );
  assert.notEqual(ran.code, 0);
  assert.match(String(ran.errors ?? ""), /simulated by fake harness/);
});
