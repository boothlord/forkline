import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import type {
  Arrival,
  Client,
  Egress,
  Machine,
  MachineId,
  Network,
  NetworkId,
  OciMachine,
  OciPoint,
  PointId,
} from "virtax";

/**
 * Forkline: git for a running computer.
 *
 * branch() captures a point of a live machine, forks one branch machine per
 * strategy from that exact memory state, runs each strategy inside its own
 * branch, verifies every branch, promotes the winner (it stays alive) and
 * removes the losers with their disks. The point can be kept for rollback().
 *
 * Winner selection: highest verify score wins; a verify result without a
 * score counts as 0; ties go to the earliest strategy in the list. All
 * strategies run, in waves of `concurrency`, so at most `concurrency + 1`
 * branch machines are alive at once (the current best plus one wave).
 */

export interface Strategy {
  /** Slug used in the branch machine name: lowercase letters, digits, dashes. */
  readonly name: string;
  /** Argv executed inside the branch machine. */
  readonly command: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  /** Per-strategy timeout in seconds. Overrides the branch-wide default. */
  readonly timeoutSeconds?: number;
}

export interface VerifyResult {
  readonly ok: boolean;
  /** Higher is better. Defaults to 0 when omitted. */
  readonly score?: number;
  readonly detail?: string;
}

export interface VerifyContext {
  readonly client: Client;
  readonly machine: OciMachine;
  readonly strategy: Strategy;
  /** Aborted when the caller aborts or the verify timeout passes. */
  readonly signal: AbortSignal;
}

export type Verify = (context: VerifyContext) => Promise<VerifyResult>;

export interface BranchOptions {
  /** Name prefix for the point and branch machines. Default "forkline". */
  readonly name?: string;
  /** Branch machines alive per wave. Default 3. */
  readonly concurrency?: number;
  /**
   * Egress for branch machines. Default false (no egress): a fork does not
   * inherit the source machine's egress and would otherwise default to
   * everything allowed, so Forkline sets this at creation and again with
   * setEgress before any strategy runs.
   */
  readonly egress?: Egress;
  /**
   * Egress to apply to the winner after promotion. Default: leave the branch
   * egress in place, so a promoted winner stays cut off until the caller
   * deliberately opens it.
   */
  readonly promoteEgress?: Egress;
  /** Net device name on the source machine. Default: its first net device. */
  readonly netDevice?: string;
  /** Keep the captured point for rollback(). Default false (removed). */
  readonly keepPoint?: boolean;
  /** Default strategy timeout in seconds. Default 60. */
  readonly strategyTimeoutSeconds?: number;
  /** Verify timeout in seconds. Default 60. */
  readonly verifyTimeoutSeconds?: number;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: AuditEvent) => void;
}

export type AuditEventType =
  | "capture-start"
  | "capture-done"
  | "fork-start"
  | "fork-done"
  | "egress-set"
  | "strategy-start"
  | "strategy-done"
  | "strategy-timeout"
  | "verify-start"
  | "verify-done"
  | "verify-error"
  | "winner-selected"
  | "cleanup-start"
  | "cleanup-done"
  | "cleanup-error"
  | "point-kept"
  | "point-removed"
  | "aborted";

export interface AuditEvent {
  readonly type: AuditEventType;
  readonly at: string;
  /** Milliseconds since branch() started. */
  readonly elapsedMs: number;
  readonly strategy?: string;
  readonly machineId?: MachineId;
  readonly durationMs?: number;
  readonly detail?: string;
  /** Position in this branch() call's audit chain, starting at 0. */
  readonly seq: number;
  /** Hash of the previous event, or AUDIT_GENESIS_HASH for seq 0. */
  readonly prevHash: string;
  /**
   * sha256 over prevHash plus the canonical JSON of every other field.
   * Editing, dropping, or reordering any earlier event breaks every hash
   * after it, which verifyAuditChain() detects. This is tamper evidence,
   * not tamper proof: there is no signing key, so someone who can rewrite
   * the whole ledger can recompute a consistent chain.
   */
  readonly hash: string;
}

/** prevHash of the first event in every chain: 64 zero hex digits. */
export const AUDIT_GENESIS_HASH = "0".repeat(64);

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
    .join(",")}}`;
}

function auditHash(event: Omit<AuditEvent, "hash">): string {
  return createHash("sha256")
    .update(`${event.prevHash}\n${canonicalJson(event)}`)
    .digest("hex");
}

export interface AuditChainVerdict {
  readonly ok: boolean;
  /** Index of the first event that fails verification, when not ok. */
  readonly brokenAt?: number;
  readonly reason?: string;
}

/**
 * Verifies a hash-chained audit ledger: sequence numbers contiguous from
 * 0, each prevHash matching the previous event's hash, and each hash
 * recomputing from the event's canonical JSON. An empty chain verifies.
 * Each branch() call starts its own chain at the genesis hash, so nested
 * levels verify independently.
 */
export function verifyAuditChain(
  events: readonly AuditEvent[],
): AuditChainVerdict {
  let prevHash = AUDIT_GENESIS_HASH;
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index] as AuditEvent;
    if (event.seq !== index) {
      return {
        ok: false,
        brokenAt: index,
        reason: `seq ${event.seq} at position ${index}`,
      };
    }
    if (event.prevHash !== prevHash) {
      return {
        ok: false,
        brokenAt: index,
        reason: "prevHash does not match the previous event hash",
      };
    }
    const { hash, ...unsigned } = event;
    if (auditHash(unsigned) !== hash) {
      return {
        ok: false,
        brokenAt: index,
        reason: "hash does not recompute from the event contents",
      };
    }
    prevHash = hash;
  }
  return { ok: true };
}

/** Serializes an audit ledger as pretty JSON with a trailing newline. */
export function serializeAuditLedger(events: readonly AuditEvent[]): string {
  return `${JSON.stringify(events, null, 2)}\n`;
}

/** Writes an audit ledger to a JSON file (UTF-8). */
export async function writeAuditLedger(
  events: readonly AuditEvent[],
  path: string,
): Promise<void> {
  await writeFile(path, serializeAuditLedger(events), "utf8");
}

export type OutcomeStatus = "winner" | "rejected" | "failed" | "timeout";

export interface BranchOutcome {
  readonly strategy: string;
  readonly status: OutcomeStatus;
  readonly machineId?: MachineId;
  readonly score?: number;
  readonly detail?: string;
  readonly strategyExitCode?: number;
  readonly forkMs?: number;
  readonly strategyMs?: number;
  readonly verifyMs?: number;
  readonly cleanupMs?: number;
}

export interface CleanupError {
  readonly what: string;
  readonly machineId?: MachineId;
  readonly message: string;
}

export interface BranchResult {
  readonly point: OciPoint;
  readonly pointKept: boolean;
  readonly winner?: { readonly strategy: string; readonly machine: OciMachine };
  readonly outcomes: readonly BranchOutcome[];
  readonly events: readonly AuditEvent[];
  /** Cleanup failures are collected here, never thrown over the result. */
  readonly cleanupErrors: readonly CleanupError[];
  readonly captureMs: number;
  readonly totalMs: number;
}

export class ForklineError extends Error {
  readonly cleanupErrors: readonly CleanupError[];
  constructor(message: string, cleanupErrors: readonly CleanupError[] = []) {
    super(message);
    this.name = "ForklineError";
    this.cleanupErrors = cleanupErrors;
  }
}

class TimeoutError extends Error {
  constructor(label: string, seconds: number) {
    super(`${label} timed out after ${seconds}s`);
    this.name = "TimeoutError";
  }
}

const SLUG = /^[a-z0-9][a-z0-9-]*$/;
const decoder = new TextDecoder();

function now(): number {
  return performance.now();
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function arrivedMachine(arrival: Arrival, what: string): Machine {
  if ("arrived" in arrival) return arrival.arrived;
  if ("calledOff" in arrival) {
    throw new ForklineError(`${what} was called off: ${arrival.why}`);
  }
  throw new ForklineError(`${what} was overtaken by another request`);
}

function asOci(machine: Machine, what: string): OciMachine {
  if (machine.kind !== "oci") {
    throw new ForklineError(`${what} is a ${machine.kind} machine; Forkline supports oci machines`);
  }
  return machine;
}

/**
 * Races a promise against a timeout and the caller's signal. The timeout
 * aborts `controller` so the underlying call can stop too; the abandoned
 * promise keeps a catch handler so it cannot surface as unhandled.
 */
async function withDeadline<T>(
  label: string,
  seconds: number,
  callerSignal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const signal = callerSignal
    ? AbortSignal.any([callerSignal, controller.signal])
    : controller.signal;
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new TimeoutError(label, seconds));
    }, seconds * 1000);
  });
  const work = run(signal);
  work.catch(() => undefined);
  try {
    return await Promise.race([work, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface BranchRun {
  outcome: BranchOutcome;
  machine?: OciMachine;
  index: number;
}

export async function branch(
  client: Client,
  source: OciMachine,
  network: Network | NetworkId | null,
  strategies: readonly Strategy[],
  verify: Verify,
  options: BranchOptions = {},
): Promise<BranchResult> {
  if (strategies.length === 0) throw new ForklineError("branch needs at least one strategy");
  const names = new Set<string>();
  for (const strategy of strategies) {
    if (!SLUG.test(strategy.name)) {
      throw new ForklineError(`strategy name "${strategy.name}" is not a slug`);
    }
    if (names.has(strategy.name)) {
      throw new ForklineError(`duplicate strategy name "${strategy.name}"`);
    }
    names.add(strategy.name);
    if (strategy.command.length === 0) {
      throw new ForklineError(`strategy "${strategy.name}" has an empty command`);
    }
  }

  const prefix = options.name ?? "forkline";
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? 3));
  const egress: Egress = options.egress ?? false;
  const strategyTimeout = options.strategyTimeoutSeconds ?? 60;
  const verifyTimeout = options.verifyTimeoutSeconds ?? 60;
  const keepPoint = options.keepPoint ?? false;

  const sourceNet = source.devices.find((device) => device.kind === "net");
  const netName = options.netDevice ?? sourceNet?.name;
  const networkRef: Network | NetworkId | undefined =
    network ?? (sourceNet?.kind === "net" ? sourceNet.network : undefined);
  if (netName !== undefined && networkRef === undefined) {
    throw new ForklineError(
      "source machine has a net device but no network was given and none could be derived",
    );
  }

  const started = now();
  const events: AuditEvent[] = [];
  const cleanupErrors: CleanupError[] = [];
  let lastHash = AUDIT_GENESIS_HASH;
  const emit = (
    type: AuditEventType,
    fields: Omit<
      AuditEvent,
      "type" | "at" | "elapsedMs" | "seq" | "prevHash" | "hash"
    > = {},
  ): void => {
    const unsigned: Omit<AuditEvent, "hash"> = {
      type,
      at: new Date().toISOString(),
      elapsedMs: Math.round(now() - started),
      ...fields,
      seq: events.length,
      prevHash: lastHash,
    };
    const event: AuditEvent = { ...unsigned, hash: auditHash(unsigned) };
    lastHash = event.hash;
    events.push(event);
    options.onEvent?.(event);
  };

  const cleanupMachine = async (
    machine: OciMachine,
    strategyName: string,
  ): Promise<number> => {
    const cleanupStart = now();
    emit("cleanup-start", { strategy: strategyName, machineId: machine.id });
    try {
      const stopped = await client.machine.stop(machine, { wait: true });
      arrivedMachine(stopped, `stop of branch ${strategyName}`);
    } catch (error) {
      // A machine that already stopped refuses stop; remove below is the
      // operation that matters, so record and continue to it.
      cleanupErrors.push({
        what: `stop branch ${strategyName}`,
        machineId: machine.id,
        message: messageOf(error),
      });
      emit("cleanup-error", {
        strategy: strategyName,
        machineId: machine.id,
        detail: `stop: ${messageOf(error)}`,
      });
    }
    try {
      await client.machine.remove(machine, { disks: "all" });
      emit("cleanup-done", {
        strategy: strategyName,
        machineId: machine.id,
        durationMs: Math.round(now() - cleanupStart),
      });
    } catch (error) {
      cleanupErrors.push({
        what: `remove branch ${strategyName}`,
        machineId: machine.id,
        message: messageOf(error),
      });
      emit("cleanup-error", {
        strategy: strategyName,
        machineId: machine.id,
        detail: `remove: ${messageOf(error)}`,
      });
    }
    return Math.round(now() - cleanupStart);
  };

  emit("capture-start", { machineId: source.id });
  const captureStart = now();
  const point = await client.machine.capture(
    source,
    { name: `${prefix}-point`, labels: { forkline: "point" } },
    { wait: true },
  );
  const captureMs = Math.round(now() - captureStart);
  emit("capture-done", { machineId: source.id, durationMs: captureMs, detail: point.id });

  const runBranch = async (strategy: Strategy, index: number): Promise<BranchRun> => {
    let machine: OciMachine | undefined;
    let forkMs: number | undefined;
    let strategyMs: number | undefined;
    let verifyMs: number | undefined;
    let strategyExitCode: number | undefined;
    try {
      emit("fork-start", { strategy: strategy.name });
      const forkStart = now();
      const resume = await client.image.point(point);
      const devices =
        netName !== undefined && networkRef !== undefined
          ? [client.machine.device.net({ name: netName, network: networkRef, egress })]
          : [];
      const arrival = await client.machine.create(
        {
          name: `${prefix}-${strategy.name}`,
          from: resume,
          devices,
          labels: { forkline: "branch", "forkline-strategy": strategy.name },
        },
        { wait: true },
      );
      machine = asOci(arrivedMachine(arrival, `fork for ${strategy.name}`), "branch");
      forkMs = Math.round(now() - forkStart);
      emit("fork-done", { strategy: strategy.name, machineId: machine.id, durationMs: forkMs });

      if (netName !== undefined) {
        // Egress was already set on the device at creation; set it again so
        // the branch policy holds even if a cluster ignores device egress
        // for machines resumed from a point. No strategy runs before this.
        await client.machine.setEgress(machine, netName, egress);
        emit("egress-set", { strategy: strategy.name, machineId: machine.id });
      }

      emit("strategy-start", { strategy: strategy.name, machineId: machine.id });
      const strategyStart = now();
      const timeout = strategy.timeoutSeconds ?? strategyTimeout;
      let execResult: { code: number; output: Uint8Array; errors: Uint8Array };
      try {
        execResult = await withDeadline("strategy", timeout, options.signal, (signal) =>
          client.machine.exec(machine as OciMachine, strategy.command, {
            timeout,
            signal,
            ...(strategy.cwd !== undefined ? { cwd: strategy.cwd } : {}),
            ...(strategy.env !== undefined ? { env: strategy.env } : {}),
          }),
        );
      } catch (error) {
        strategyMs = Math.round(now() - strategyStart);
        if (error instanceof TimeoutError) {
          emit("strategy-timeout", {
            strategy: strategy.name,
            machineId: machine.id,
            durationMs: strategyMs,
          });
          return {
            index,
            machine,
            outcome: {
              strategy: strategy.name,
              status: "timeout",
              machineId: machine.id,
              detail: error.message,
              forkMs,
              strategyMs,
            },
          };
        }
        throw error;
      }
      strategyMs = Math.round(now() - strategyStart);
      strategyExitCode = execResult.code;
      emit("strategy-done", {
        strategy: strategy.name,
        machineId: machine.id,
        durationMs: strategyMs,
        detail: `exit ${execResult.code}`,
      });

      emit("verify-start", { strategy: strategy.name, machineId: machine.id });
      const verifyStart = now();
      let verdict: VerifyResult;
      try {
        verdict = await withDeadline("verify", verifyTimeout, options.signal, (signal) =>
          verify({ client, machine: machine as OciMachine, strategy, signal }),
        );
      } catch (error) {
        verifyMs = Math.round(now() - verifyStart);
        emit("verify-error", {
          strategy: strategy.name,
          machineId: machine.id,
          durationMs: verifyMs,
          detail: messageOf(error),
        });
        return {
          index,
          machine,
          outcome: {
            strategy: strategy.name,
            status: "failed",
            machineId: machine.id,
            detail: `verify threw: ${messageOf(error)}`,
            strategyExitCode,
            forkMs,
            strategyMs,
            verifyMs,
          },
        };
      }
      verifyMs = Math.round(now() - verifyStart);
      emit("verify-done", {
        strategy: strategy.name,
        machineId: machine.id,
        durationMs: verifyMs,
        detail: verdict.ok ? `ok score ${verdict.score ?? 0}` : "rejected",
      });
      return {
        index,
        machine,
        outcome: {
          strategy: strategy.name,
          // A passing branch is a candidate (it carries a score) until
          // selection promotes one to "winner"; the rest stay "rejected".
          status: "rejected",
          machineId: machine.id,
          ...(verdict.ok ? { score: verdict.score ?? 0 } : {}),
          ...(verdict.detail !== undefined ? { detail: verdict.detail } : {}),
          strategyExitCode,
          forkMs,
          strategyMs,
          verifyMs,
        },
      };
    } catch (error) {
      const detail = options.signal?.aborted
        ? `aborted: ${messageOf(error)}`
        : messageOf(error);
      return {
        index,
        ...(machine !== undefined ? { machine } : {}),
        outcome: {
          strategy: strategy.name,
          status: "failed",
          ...(machine !== undefined ? { machineId: machine.id } : {}),
          detail,
          ...(strategyExitCode !== undefined ? { strategyExitCode } : {}),
          ...(forkMs !== undefined ? { forkMs } : {}),
          ...(strategyMs !== undefined ? { strategyMs } : {}),
          ...(verifyMs !== undefined ? { verifyMs } : {}),
        },
      };
    }
  };

  const outcomes: BranchOutcome[] = [];
  let best: BranchRun | undefined;

  const finishPoint = async (): Promise<boolean> => {
    if (keepPoint) {
      emit("point-kept", { detail: point.id });
      return true;
    }
    try {
      await client.point.remove(point);
      emit("point-removed", { detail: point.id });
      return false;
    } catch (error) {
      cleanupErrors.push({ what: "remove point", message: messageOf(error) });
      emit("cleanup-error", { detail: `remove point: ${messageOf(error)}` });
      return true;
    }
  };

  try {
    for (let offset = 0; offset < strategies.length; offset += concurrency) {
      if (options.signal?.aborted) throw new ForklineError("branch aborted by caller");
      const wave = strategies.slice(offset, offset + concurrency);
      const runs = await Promise.all(
        wave.map((strategy, i) => runBranch(strategy, offset + i)),
      );

      const candidates = runs.filter(
        (run) => run.machine !== undefined && run.outcome.score !== undefined,
      );
      candidates.sort(
        (a, b) => (b.outcome.score ?? 0) - (a.outcome.score ?? 0) || a.index - b.index,
      );
      const waveBest = candidates[0];

      for (const run of runs) {
        const isWaveBest = waveBest !== undefined && run === waveBest;
        const beatsBest =
          isWaveBest &&
          (best === undefined || (run.outcome.score ?? 0) > (best.outcome.score ?? 0));
        if (beatsBest) {
          if (best?.machine !== undefined) {
            const cleanupMs = await cleanupMachine(best.machine, best.outcome.strategy);
            outcomes.push({ ...best.outcome, cleanupMs });
          }
          best = run;
        } else if (run.machine !== undefined) {
          const cleanupMs = await cleanupMachine(run.machine, run.outcome.strategy);
          outcomes.push({ ...run.outcome, cleanupMs });
        } else {
          outcomes.push(run.outcome);
        }
      }
      if (options.signal?.aborted) throw new ForklineError("branch aborted by caller");
    }
  } catch (error) {
    emit("aborted", { detail: messageOf(error) });
    if (best?.machine !== undefined) {
      await cleanupMachine(best.machine, best.outcome.strategy);
    }
    await finishPoint();
    if (error instanceof ForklineError) {
      throw new ForklineError(error.message, [...cleanupErrors]);
    }
    throw new ForklineError(messageOf(error), [...cleanupErrors]);
  }

  let winner: BranchResult["winner"];
  if (best?.machine !== undefined) {
    outcomes.push({ ...best.outcome, status: "winner" });
    emit("winner-selected", {
      strategy: best.outcome.strategy,
      machineId: best.machine.id,
      detail: `score ${best.outcome.score ?? 0}`,
    });
    if (options.promoteEgress !== undefined && netName !== undefined) {
      try {
        await client.machine.setEgress(best.machine, netName, options.promoteEgress);
        emit("egress-set", { strategy: best.outcome.strategy, machineId: best.machine.id });
      } catch (error) {
        cleanupErrors.push({
          what: "set winner egress",
          machineId: best.machine.id,
          message: messageOf(error),
        });
      }
    }
    winner = { strategy: best.outcome.strategy, machine: best.machine };
  }

  const pointKept = await finishPoint();
  outcomes.sort(
    (a, b) =>
      strategies.findIndex((s) => s.name === a.strategy) -
      strategies.findIndex((s) => s.name === b.strategy),
  );

  return {
    point,
    pointKept,
    ...(winner !== undefined ? { winner } : {}),
    outcomes,
    events,
    cleanupErrors,
    captureMs,
    totalMs: Math.round(now() - started),
  };
}

/**
 * One level of a nested branch: the strategies to try and how to verify
 * them, plus per-level branch options that override the nested defaults.
 */
export interface BranchLevelSpec {
  readonly strategies: readonly Strategy[];
  readonly verify: Verify;
  readonly options?: BranchOptions;
}

/**
 * A nested level is either a fixed spec or a factory that receives the
 * previous level's result (undefined for the first level) and the depth.
 * The factory form lets a level depend on what the previous winner proved,
 * for example a verify baseline taken from the winner's score.
 */
export type BranchLevel =
  | BranchLevelSpec
  | ((previous: BranchResult | undefined, depth: number) => BranchLevelSpec);

export interface NestedBranchResult {
  /** One result per level that ran, in order. */
  readonly levels: readonly BranchResult[];
  /** Winner of the deepest level that produced one, if every level did. */
  readonly winner?: { readonly strategy: string; readonly machine: OciMachine };
  /** Depth of the winning level (0-based), when there is a winner. */
  readonly winnerDepth?: number;
}

/**
 * Nested branching: branch(), then branch() again from the promoted
 * winner, for as many levels as given. Each level captures the previous
 * winner live, so memory state carries through every level: a counter the
 * level 1 winner kept is the counter level 2 branches inherit.
 *
 * Stops early when a level produces no winner; the levels that ran are
 * still returned, with no overall winner. `options` are defaults for every
 * level; a level's own options override them, except `onEvent`, where both
 * the nested and the level callback are called. Level names default to
 * `<name>-l<depth+1>` so branch machines stay distinguishable per level.
 *
 * Earlier winners stay alive (each is the next level's source); removing
 * them, the original source, and any kept points is the caller's job.
 */
export async function branchNested(
  client: Client,
  source: OciMachine,
  network: Network | NetworkId | null,
  levels: readonly BranchLevel[],
  options: BranchOptions = {},
): Promise<NestedBranchResult> {
  if (levels.length === 0) {
    throw new ForklineError("branchNested needs at least one level");
  }
  const results: BranchResult[] = [];
  let current = source;
  let previous: BranchResult | undefined;
  for (let depth = 0; depth < levels.length; depth += 1) {
    const level = levels[depth] as BranchLevel;
    const spec = typeof level === "function" ? level(previous, depth) : level;
    const levelOptions = spec.options ?? {};
    const onEvent =
      options.onEvent !== undefined || levelOptions.onEvent !== undefined
        ? (event: AuditEvent): void => {
            options.onEvent?.(event);
            levelOptions.onEvent?.(event);
          }
        : undefined;
    const result = await branch(client, current, network, spec.strategies, spec.verify, {
      ...options,
      ...levelOptions,
      name: levelOptions.name ?? `${options.name ?? "forkline"}-l${depth + 1}`,
      ...(onEvent !== undefined ? { onEvent } : {}),
    });
    results.push(result);
    previous = result;
    if (result.winner === undefined) {
      return { levels: results };
    }
    current = result.winner.machine;
    if (depth === levels.length - 1) {
      return { levels: results, winner: result.winner, winnerDepth: depth };
    }
  }
  // Unreachable: the loop returns on the last level or on a missing winner.
  return { levels: results };
}

export interface RollbackOptions {
  readonly name?: string;
  /** Egress for the rolled-back machine. Default false. */
  readonly egress?: Egress;
  readonly netDevice?: string;
}

/**
 * Creates a fresh machine from a kept point: the computer as it was at
 * capture time, memory included. The point itself is left in place so the
 * caller can roll back again or remove it with client.point.remove.
 */
export async function rollback(
  client: Client,
  point: OciPoint,
  network: Network | NetworkId | null,
  options: RollbackOptions = {},
): Promise<OciMachine> {
  const pointNet = point.shape.devices.find((device) => device.kind === "net");
  const netName = options.netDevice ?? pointNet?.name;
  const networkRef: Network | NetworkId | undefined =
    network ?? (pointNet?.kind === "net" ? pointNet.network : undefined);
  if (netName !== undefined && networkRef === undefined) {
    throw new ForklineError("point has a net device but no network was given");
  }
  const egress: Egress = options.egress ?? false;
  const resume = await client.image.point(point);
  const devices =
    netName !== undefined && networkRef !== undefined
      ? [client.machine.device.net({ name: netName, network: networkRef, egress })]
      : [];
  const arrival = await client.machine.create(
    {
      name: options.name ?? "forkline-rollback",
      from: resume,
      devices,
      labels: { forkline: "rollback" },
    },
    { wait: true },
  );
  const machine = asOci(arrivedMachine(arrival, "rollback"), "rollback");
  if (netName !== undefined) {
    await client.machine.setEgress(machine, netName, egress);
  }
  return machine;
}

/** Stops a machine and removes it with all its disks. Throws on failure. */
export async function removeMachine(client: Client, machine: Machine): Promise<void> {
  const stopped = await client.machine.stop(machine, { wait: true });
  arrivedMachine(stopped, "stop");
  await client.machine.remove(machine, { disks: "all" });
}

export function decodeOutput(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

export type { MachineId, PointId };
