import assert from "node:assert/strict";
import { test } from "node:test";
import { connect, MiB, type Client, type OciMachine } from "virtax";
import { control, type Control } from "virtax/testing";
import { branch, decodeOutput, rollback, type Strategy, type Verify } from "../src/index.js";
import {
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
  };
}

function verifyService(egressSeen?: Map<string, unknown>): Verify {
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
      ok: state.healthy && state.counter > BASELINE,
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
