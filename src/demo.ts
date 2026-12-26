import { connect, MiB, type Client, type OciMachine } from "virtax";
import { control, type Control } from "virtax/testing";
import { branch, decodeOutput, removeMachine, type Strategy, type Verify } from "./index.js";
import {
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
 */

const IMAGE = process.env.FORKLINE_IMAGE ?? "docker.io/library/python:3.13-alpine";

async function execText(
  client: Client,
  machine: OciMachine,
  command: readonly string[],
): Promise<{ code: number; text: string }> {
  const result = await client.machine.exec(machine, command, { timeout: 30 });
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
    const { code, text } = await execText(client, machine, serviceCommand("status"));
    if (code !== 0) return { ok: false, detail: "service unreachable" };
    const state = JSON.parse(text) as ServiceState;
    const continuity = state.counter > baseline;
    return {
      ok: state.healthy && continuity,
      score: state.counter,
      detail:
        `healthy=${state.healthy} counter=${state.counter} ` +
        `baseline=${baseline} continuity=${continuity}`,
    };
  };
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

const mode = process.argv[2];
if (mode !== "fake" && mode !== "real") {
  console.error("usage: demo.js <fake|real>");
  process.exit(2);
}
run(mode).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  if (error !== null && typeof error === "object" && "failure" in error) {
    console.error(JSON.stringify(error.failure));
  }
  process.exit(1);
});
