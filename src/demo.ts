import { connect, MiB, type Client, type OciMachine } from "virtax";
import { control, type Control } from "virtax/testing";
import {
  branch,
  branchNested,
  decodeOutput,
  removeMachine,
  rollback,
  verifyAuditChain,
  type BranchResult,
  type Strategy,
  type Verify,
} from "./index.js";
import {
  EGRESS_PROBE_COMMAND,
  SERVICE_CLI_PY,
  SERVICE_PY,
  fakeServiceExec,
  seedServiceState,
  serviceCommand,
  type ServiceState,
} from "./fake-service.js";

/**
 * Demo scenario: a service is broken but its in-memory counter has history.
 * Three strategies fork from the same captured point:
 *   destructive-kill   kills the service outright
 *   restart-service    healthy again, but the counter resets to zero
 *   repair-in-place    fixes the mode, counter keeps counting
 * Verify requires healthy AND counter past the capture baseline, so only a
 * branch that inherited the running memory can win.
 *
 * Nested mode (demo:nested) branches again from the promoted winner with a
 * second set of strategies. The level 2 baseline is the level 1 winner's
 * counter, so continuity has to carry through both captures:
 * baseline 5, level 1 winner 6, level 2 winner past 6.
 *
 * Rollback mode (demo:rollback) promotes a winner, then rolls back to the
 * kept point and checks the restored machine matches the capture state:
 * broken service, counter back at the baseline (the status call that
 * observes it increments it by one, so it reads baseline + 1).
 *
 * Egress proof is opt-in (FORKLINE_PROVE_EGRESS=1): verify then also
 * tries an outbound HTTP request from inside each branch and requires it
 * to fail. It is off by default so the recorded demo path stays exactly
 * as proven on a small host; on a real cluster each probe can add its
 * timeout to verify. In fake mode the probe failure is simulated by the
 * harness and labelled as such; only a real run proves the policy.
 */

const PROVE_EGRESS = process.env.FORKLINE_PROVE_EGRESS === "1";

const IMAGE = process.env.FORKLINE_IMAGE ?? "docker.io/library/python:3.13-alpine";

async function execText(
  client: Client,
  machine: OciMachine,
  command: readonly string[],
  timeout = 30,
): Promise<{ code: number; text: string }> {
  const result = await client.machine.exec(machine, command, { timeout });
  return { code: result.code, text: decodeOutput(result.output).trim() };
}

async function status(client: Client, machine: OciMachine): Promise<ServiceState> {
  const { code, text } = await execText(client, machine, serviceCommand("status"));
  if (code !== 0) throw new Error(`status failed with exit ${code}: ${text}`);
  return JSON.parse(text) as ServiceState;
}

async function setupSource(client: Client): Promise<{
  networkId: string;
  run: string;
  source: OciMachine;
  baseline: number;
}> {
  const run = Date.now().toString(36);
  const network = await client.network.create({ name: `forkline-demo-${run}` });
  const image = await client.image.oci(IMAGE, { name: `forkline-demo-boot-${run}` });
  const arrival = await client.machine.create(
    {
      name: `forkline-demo-source-${run}`,
      from: image,
      cpus: 1,
      memory: MiB(512),
      devices: [
        client.machine.device.net({ name: "eth0", network, egress: false }),
      ],
      command: ["sleep"],
      args: ["3600"],
      labels: { forkline: "demo-source" },
    },
    { wait: true },
  );
  if (!("arrived" in arrival)) {
    const detail =
      "calledOff" in arrival
        ? `called off while ${arrival.doing}: ${arrival.why}`
        : "overtaken by another request";
    const machine = "calledOff" in arrival ? arrival.calledOff : arrival.overtaken;
    throw new Error(
      `source machine ${machine.id} did not arrive (${detail}); ` +
        `phase=${machine.phase} kind=${machine.kind}`,
    );
  }
  if (arrival.arrived.kind !== "oci") {
    throw new Error(
      `source machine ${arrival.arrived.id} arrived as kind=${arrival.arrived.kind}, expected oci`,
    );
  }
  const source = arrival.arrived;
  await client.machine.fs.mkdir(source, "/app");
  await client.machine.fs.write(source, "/app/service.py", SERVICE_PY);
  await client.machine.fs.write(source, "/app/forkline-service.py", SERVICE_CLI_PY);
  const started = await execText(client, source, serviceCommand("start"));
  if (started.code !== 0) throw new Error(`service start failed: ${started.text}`);

  let baseline = 0;
  for (let tick = 0; tick < 5; tick += 1) {
    baseline = (await status(client, source)).counter;
  }
  return { networkId: network.id, run, source, baseline };
}

function demoStrategies(): Strategy[] {
  return [
    { name: "destructive-kill", command: serviceCommand("kill") },
    { name: "restart-service", command: serviceCommand("restart") },
    { name: "repair-in-place", command: serviceCommand("repair") },
  ];
}

function demoVerify(baseline: number): Verify {
  return async ({ client, machine }) => {
    let egressDetail = "";
    let egressBlocked = true;
    if (PROVE_EGRESS) {
      const probe = await execText(client, machine, EGRESS_PROBE_COMMAND, 10);
      egressBlocked = probe.code !== 0;
      egressDetail = egressBlocked ? " egress=blocked" : " egress=REACHABLE";
    }
    const { code, text } = await execText(client, machine, serviceCommand("status"));
    if (code !== 0) {
      return { ok: false, detail: `service unreachable${egressDetail}` };
    }
    const state = JSON.parse(text) as ServiceState;
    const continuity = state.counter > baseline;
    return {
      ok: state.healthy && continuity && egressBlocked,
      score: state.counter,
      detail:
        `healthy=${state.healthy} counter=${state.counter} ` +
        `baseline=${baseline} continuity=${continuity}${egressDetail}`,
    };
  };
}

function nestedLevel2Strategies(): Strategy[] {
  return [
    { name: "kill-winner", command: serviceCommand("kill") },
    { name: "restart-winner", command: serviceCommand("restart") },
    { name: "repair-again", command: serviceCommand("repair") },
  ];
}

function printResult(result: BranchResult): void {
  console.log(`capture ${result.captureMs}ms, total ${result.totalMs}ms`);
  console.log(
    ["strategy", "status", "score", "fork", "run", "verify", "detail"]
      .map((cell) => cell.padEnd(18))
      .join(""),
  );
  for (const outcome of result.outcomes) {
    console.log(
      [
        outcome.strategy,
        outcome.status,
        outcome.score === undefined ? "-" : String(outcome.score),
        outcome.forkMs === undefined ? "-" : `${outcome.forkMs}ms`,
        outcome.strategyMs === undefined ? "-" : `${outcome.strategyMs}ms`,
        outcome.verifyMs === undefined ? "-" : `${outcome.verifyMs}ms`,
        outcome.detail ?? "",
      ]
        .map((cell) => cell.padEnd(18))
        .join(""),
    );
  }
  if (result.cleanupErrors.length > 0) {
    console.log(`cleanup errors: ${JSON.stringify(result.cleanupErrors)}`);
  }
  const verdict = verifyAuditChain(result.events);
  console.log(
    verdict.ok
      ? `audit ledger: ${result.events.length} events, hash chain verifies`
      : `audit ledger BROKEN at ${verdict.brokenAt}: ${verdict.reason}`,
  );
}

async function run(mode: "fake" | "real"): Promise<void> {
  let cluster: Control | undefined;
  let client: Client;
  if (mode === "fake") {
    cluster = await control({ exec: fakeServiceExec() });
    client = await connect({ endpoint: "fake", apiKey: "fake" });
    console.log("Forkline demo (fake control plane: timings are fake, no cluster involved)");
  } else {
    client = await connect();
    console.log("Forkline demo (real cluster)");
  }

  try {
    const { networkId, run, source, baseline } = await setupSource(client);
    console.log(
      `source ${source.id} running a broken service, counter baseline ${baseline}`,
    );

    const concurrency = Number(process.env.FORKLINE_CONCURRENCY ?? "3");
    const result = await branch(
      client,
      source,
      networkId as `net_${string}`,
      demoStrategies(),
      demoVerify(baseline),
      {
        name: `forkline-demo-${run}`,
        concurrency,
        keepPoint: true,
        onEvent: (event) => {
          // The fake control plane does not copy guest memory on fork, so
          // seed each fake fork with the captured service state. On a real
          // cluster the fork inherits it from copied memory instead.
          if (cluster !== undefined && event.type === "fork-done" && event.machineId) {
            seedServiceState(cluster, event.machineId, {
              counter: baseline,
              healthy: false,
              mode: "broken",
            });
          }
        },
      },
    );

    printResult(result);
    if (result.winner === undefined) {
      throw new Error("no strategy passed verification");
    }
    console.log(
      `winner ${result.winner.strategy} on machine ${result.winner.machine.id} ` +
        `(still running, egress off)`,
    );
    console.log(`point ${result.point.id} kept for rollback`);

    if (mode === "fake") {
      await removeMachine(client, result.winner.machine);
      await removeMachine(client, source);
      await client.point.remove(result.point);
      await client.network.remove(networkId as `net_${string}`);
      console.log("fake demo cleaned up: winner, source, point and network removed");
    } else {
      console.log(
        `left running for inspection: source=${source.id} winner=${result.winner.machine.id} ` +
          `point=${result.point.id} network=${networkId}`,
      );
      console.log("remove them with vx when done (vx machine remove, after stopping)");
    }
  } finally {
    await client.close();
    await cluster?.close();
  }
}

async function runNested(mode: "fake" | "real"): Promise<void> {
  let cluster: Control | undefined;
  let client: Client;
  if (mode === "fake") {
    cluster = await control({ exec: fakeServiceExec() });
    client = await connect({ endpoint: "fake", apiKey: "fake" });
    console.log(
      "Forkline nested demo (fake control plane: timings are fake, no cluster involved)",
    );
  } else {
    client = await connect();
    console.log("Forkline nested demo (real cluster)");
  }

  try {
    const { networkId, run, source, baseline } = await setupSource(client);
    console.log(
      `source ${source.id} running a broken service, counter baseline ${baseline}`,
    );
    const concurrency = Number(process.env.FORKLINE_CONCURRENCY ?? "3");

    // Fake forks do not inherit guest memory, so seed each fake fork with
    // the state its source had at capture time (see fake-service.ts). On a
    // real cluster the fork inherits it from copied memory instead, at
    // both levels.
    const seed = (state: ServiceState) => (event: { type: string; machineId?: string }) => {
      if (cluster !== undefined && event.type === "fork-done" && event.machineId) {
        seedServiceState(cluster, event.machineId, state);
      }
    };

    const result = await branchNested(
      client,
      source,
      networkId as `net_${string}`,
      [
        {
          strategies: demoStrategies(),
          verify: demoVerify(baseline),
          options: {
            onEvent: seed({ counter: baseline, healthy: false, mode: "broken" }),
          },
        },
        (previous) => {
          // Level 2 baseline: the counter the level 1 winner proved it
          // kept (its verify score). Continuity must carry past it again.
          const winnerOutcome = previous?.outcomes.find(
            (outcome) => outcome.status === "winner",
          );
          const level2Baseline = winnerOutcome?.score ?? baseline;
          return {
            strategies: nestedLevel2Strategies(),
            verify: demoVerify(level2Baseline),
            options: {
              onEvent: seed({
                counter: level2Baseline,
                healthy: true,
                mode: "fixed",
              }),
            },
          };
        },
      ],
      { name: `forkline-nested-${run}`, concurrency, keepPoint: true },
    );

    result.levels.forEach((level, depth) => {
      console.log(`level ${depth + 1}:`);
      printResult(level);
      if (level.winner !== undefined) {
        console.log(
          `level ${depth + 1} winner ${level.winner.strategy} on machine ` +
            `${level.winner.machine.id} (still running, egress off)`,
        );
      }
      console.log(`level ${depth + 1} point ${level.point.id} kept for rollback`);
    });
    if (result.winner === undefined) {
      throw new Error("nested demo produced no winner at every level");
    }
    const counters = result.levels.map(
      (level) => level.outcomes.find((outcome) => outcome.status === "winner")?.score,
    );
    console.log(
      `counter continuity: baseline ${baseline} -> level 1 winner ${counters[0]} ` +
        `-> level 2 winner ${counters[1]}`,
    );

    if (mode === "fake") {
      for (const level of [...result.levels].reverse()) {
        if (level.winner !== undefined) {
          await removeMachine(client, level.winner.machine);
        }
        await client.point.remove(level.point);
      }
      await removeMachine(client, source);
      await client.network.remove(networkId as `net_${string}`);
      console.log(
        "fake nested demo cleaned up: winners, source, points and network removed",
      );
    } else {
      const winners = result.levels
        .map((level) => level.winner?.machine.id)
        .filter((id) => id !== undefined)
        .join(",");
      const points = result.levels.map((level) => level.point.id).join(",");
      console.log(
        `left running for inspection: source=${source.id} winners=${winners} ` +
          `points=${points} network=${networkId}`,
      );
      console.log("remove them with vx when done (vx machine remove, after stopping)");
    }
  } finally {
    await client.close();
    await cluster?.close();
  }
}

async function runRollback(mode: "fake" | "real"): Promise<void> {
  let cluster: Control | undefined;
  let client: Client;
  if (mode === "fake") {
    cluster = await control({ exec: fakeServiceExec() });
    client = await connect({ endpoint: "fake", apiKey: "fake" });
    console.log(
      "Forkline rollback demo (fake control plane: timings are fake, no cluster involved)",
    );
  } else {
    client = await connect();
    console.log("Forkline rollback demo (real cluster)");
  }

  try {
    const { networkId, run, source, baseline } = await setupSource(client);
    console.log(
      `source ${source.id} running a broken service, counter baseline ${baseline}`,
    );
    const concurrency = Number(process.env.FORKLINE_CONCURRENCY ?? "3");
    const result = await branch(
      client,
      source,
      networkId as `net_${string}`,
      demoStrategies(),
      demoVerify(baseline),
      {
        name: `forkline-rollback-${run}`,
        concurrency,
        keepPoint: true,
        onEvent: (event) => {
          if (cluster !== undefined && event.type === "fork-done" && event.machineId) {
            seedServiceState(cluster, event.machineId, {
              counter: baseline,
              healthy: false,
              mode: "broken",
            });
          }
        },
      },
    );
    printResult(result);
    if (result.winner === undefined) {
      throw new Error("no strategy passed verification");
    }
    const winnerScore = result.outcomes.find(
      (outcome) => outcome.status === "winner",
    )?.score;
    console.log(
      `promoted ${result.winner.strategy} counter=${winnerScore} on machine ` +
        `${result.winner.machine.id}`,
    );

    const restored = await rollback(client, result.point, networkId as `net_${string}`, {
      name: `forkline-rolled-back-${run}`,
    });
    if (cluster !== undefined) {
      // The fake plane does not copy guest memory from a point, so seed
      // the capture-time state a real rollback would resume with. The
      // rollback() call itself is the same code path as real mode.
      seedServiceState(cluster, restored.id, {
        counter: baseline,
        healthy: false,
        mode: "broken",
      });
      console.log(
        "fake mode: restored state seeded (fake plane does not copy memory)",
      );
    }
    const state = await status(client, restored);
    // Status increments the counter before reporting, so a machine
    // restored to the capture baseline reads baseline + 1, broken again.
    const matches = !state.healthy && state.counter === baseline + 1;
    console.log(
      `rolled back to point ${result.point.id} on machine ${restored.id}: ` +
        `healthy=${state.healthy} counter=${state.counter} ` +
        `capture baseline=${baseline} matches-capture=${matches}`,
    );
    if (!matches) {
      throw new Error("rolled-back machine does not match the capture state");
    }

    if (mode === "fake") {
      await removeMachine(client, restored);
      await removeMachine(client, result.winner.machine);
      await removeMachine(client, source);
      await client.point.remove(result.point);
      await client.network.remove(networkId as `net_${string}`);
      console.log(
        "fake rollback demo cleaned up: restored, winner, source, point and network removed",
      );
    } else {
      console.log(
        `left running for inspection: source=${source.id} ` +
          `winner=${result.winner.machine.id} restored=${restored.id} ` +
          `point=${result.point.id} network=${networkId}`,
      );
      console.log("remove them with vx when done (vx machine remove, after stopping)");
    }
  } finally {
    await client.close();
    await cluster?.close();
  }
}

const mode = process.argv[2];
const nested = mode === "nested" || mode === "nested-real";
const rollbackMode = mode === "rollback" || mode === "rollback-real";
const effectiveMode: "fake" | "real" | undefined =
  mode === "fake" || mode === "rollback"
    ? "fake"
    : mode === "real" || mode === "nested-real" || mode === "rollback-real"
      ? "real"
      : mode === "nested"
        ? // demo:nested runs fake unless a real cluster is configured.
          process.env.VIRTAX_API !== undefined
          ? "real"
          : "fake"
        : undefined;
if (effectiveMode === undefined) {
  console.error(
    "usage: demo.js <fake|real|nested|nested-real|rollback|rollback-real>",
  );
  process.exit(2);
}
(nested
  ? runNested(effectiveMode)
  : rollbackMode
    ? runRollback(effectiveMode)
    : run(effectiveMode)
).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  if (error !== null && typeof error === "object" && "failure" in error) {
    console.error(JSON.stringify(error.failure));
  }
  process.exit(1);
});
