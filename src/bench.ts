import { connect, MiB, type Client, type OciMachine } from "virtax";
import { control, type Control } from "virtax/testing";
import { branch, removeMachine } from "./index.js";
import { fakeServiceExec } from "./fake-service.js";

/**
 * Capture+fork benchmark: repeat branch() with one trivial strategy and
 * report the capture and fork timings from each run.
 *
 * Fake mode (default, no env) runs against the SDK's in-memory fake
 * control plane; those numbers measure the fake, not a Virtax cluster,
 * and are labelled fake in the output. When VIRTAX_API is set (or with
 * the `real` argument) the same harness runs against that cluster through
 * connect(), which reads VIRTAX_API and VIRTAX_API_KEY. Real runs clean
 * up everything they create: winner, source, point and network.
 *
 * Runs: FORKLINE_BENCH_RUNS or the first numeric argument, default 5.
 * Branch size matches the demo: 512 MiB, 1 CPU, python:3.13-alpine
 * (override the image with FORKLINE_IMAGE).
 */

const IMAGE = process.env.FORKLINE_IMAGE ?? "docker.io/library/python:3.13-alpine";

interface Sample {
  captureMs: number;
  forkMs: number;
}

function stats(values: readonly number[]): { median: number; min: number; max: number } {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 1
      ? (sorted[mid] as number)
      : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
  return { median, min: sorted[0] as number, max: sorted[sorted.length - 1] as number };
}

async function setupSource(
  client: Client,
  run: string,
): Promise<{ networkId: `net_${string}`; source: OciMachine }> {
  const network = await client.network.create({ name: `forkline-bench-${run}` });
  const image = await client.image.oci(IMAGE, { name: `forkline-bench-boot-${run}` });
  const arrival = await client.machine.create(
    {
      name: `forkline-bench-source-${run}`,
      from: image,
      cpus: 1,
      memory: MiB(512),
      devices: [client.machine.device.net({ name: "eth0", network, egress: false })],
      command: ["sleep"],
      args: ["3600"],
      labels: { forkline: "bench-source" },
    },
    { wait: true },
  );
  if (!("arrived" in arrival) || arrival.arrived.kind !== "oci") {
    throw new Error("bench source machine did not arrive as an oci machine");
  }
  return { networkId: network.id, source: arrival.arrived };
}

async function run(mode: "fake" | "real", runs: number): Promise<void> {
  let cluster: Control | undefined;
  let client: Client;
  if (mode === "fake") {
    cluster = await control({ exec: fakeServiceExec() });
    client = await connect({ endpoint: "fake", apiKey: "fake" });
    console.log(
      "Forkline bench (fake control plane: timings are fake, no cluster involved)",
    );
  } else {
    client = await connect();
    console.log("Forkline bench (real cluster)");
  }

  const runId = Date.now().toString(36);
  try {
    const { networkId, source } = await setupSource(client, runId);
    console.log(
      `source ${source.id} (512 MiB, 1 CPU), ${runs} capture+fork repetitions`,
    );
    const samples: Sample[] = [];
    for (let i = 0; i < runs; i += 1) {
      const result = await branch(
        client,
        source,
        networkId,
        [{ name: "noop", command: ["true"] }],
        async () => ({ ok: true, score: 1 }),
        { name: `forkline-bench-${runId}-${i}`, concurrency: 1 },
      );
      const forkMs = result.outcomes[0]?.forkMs;
      if (result.winner === undefined || forkMs === undefined) {
        throw new Error(`bench run ${i + 1} produced no winner`);
      }
      samples.push({ captureMs: result.captureMs, forkMs });
      await removeMachine(client, result.winner.machine);
    }
    await removeMachine(client, source);
    await client.network.remove(networkId);

    console.log(
      ["run", "capture", "fork"].map((cell) => cell.padEnd(14)).join(""),
    );
    samples.forEach((sample, i) => {
      console.log(
        [String(i + 1), `${sample.captureMs}ms`, `${sample.forkMs}ms`]
          .map((cell) => cell.padEnd(14))
          .join(""),
      );
    });
    const capture = stats(samples.map((sample) => sample.captureMs));
    const fork = stats(samples.map((sample) => sample.forkMs));
    console.log(
      ["median", `${capture.median}ms`, `${fork.median}ms`]
        .map((cell) => cell.padEnd(14))
        .join(""),
    );
    console.log(
      ["min", `${capture.min}ms`, `${fork.min}ms`]
        .map((cell) => cell.padEnd(14))
        .join(""),
    );
    console.log(
      ["max", `${capture.max}ms`, `${fork.max}ms`]
        .map((cell) => cell.padEnd(14))
        .join(""),
    );
    if (mode === "fake") {
      console.log(
        "fake timings: these measure the in-memory fake control plane, " +
          "not a Virtax cluster. Set VIRTAX_API and VIRTAX_API_KEY for real numbers.",
      );
    }
  } finally {
    await client.close();
    await cluster?.close();
  }
}

const args = process.argv.slice(2);
const mode: "fake" | "real" =
  args.includes("real") || process.env.VIRTAX_API !== undefined ? "real" : "fake";
const runsArg = args.find((arg) => /^[0-9]+$/.test(arg));
const runs = Math.max(
  1,
  Math.floor(Number(runsArg ?? process.env.FORKLINE_BENCH_RUNS ?? "5")),
);
run(mode, runs).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  if (error !== null && typeof error === "object" && "failure" in error) {
    console.error(JSON.stringify(error.failure));
  }
  process.exit(1);
});
