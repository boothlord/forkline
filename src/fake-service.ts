import type { Control, FakeEntry, FakeExec, FakeRan } from "virtax/testing";

/**
 * The demo workload: a small service whose counter lives in process memory.
 * On a real cluster it runs as the Python scripts below; the counter only
 * survives a fork because the fork copies the running machine's memory.
 * A restart fixes the service but resets the counter to zero, which is how
 * the demo tells a real memory fork apart from a reboot.
 *
 * The fake control plane (virtax/testing) does not copy guest memory or
 * files when a machine is forked from a point, so the fake harness keeps
 * the service state in the machine's file map instead and the demo/tests
 * seed each fork with the state captured from the source. Everything after
 * seeding (strategies, verify, winner selection) runs through the same
 * branch() code as the real demo; only the guest is simulated.
 */

export interface ServiceState {
  counter: number;
  healthy: boolean;
  mode: "broken" | "fixed";
}

export const SERVICE_STATE_PATH = "/app/state.json";
export const SERVICE_CLI: readonly string[] = ["python3", "/app/forkline-service.py"];

export function serviceCommand(subcommand: string): string[] {
  return [...SERVICE_CLI, subcommand];
}

/**
 * Outbound egress probe: succeeds only if the machine can reach the
 * internet. On a real cluster this is a plain HTTP request from inside
 * the branch, so with egress off it must fail. The fake harness cannot
 * make real requests; it recognizes the marker comment and fails the
 * probe as a labelled simulation of egress being off. That simulation
 * proves the demo wiring, not the network policy: only a real run
 * proves egress is actually blocked.
 */
export const EGRESS_PROBE_COMMAND: readonly string[] = [
  "python3",
  "-c",
  "import urllib.request; " +
    "urllib.request.urlopen('http://example.com', timeout=3); " +
    "print('reachable')  # forkline-egress-probe",
];

function readState(files: Map<string, FakeEntry>): ServiceState | undefined {
  const entry = files.get(SERVICE_STATE_PATH);
  if (entry?.bytes === undefined) return undefined;
  return JSON.parse(new TextDecoder().decode(entry.bytes)) as ServiceState;
}

function writeState(files: Map<string, FakeEntry>, state: ServiceState): void {
  files.set("/app", { type: "ENTRY_TYPE_DIRECTORY" });
  files.set(SERVICE_STATE_PATH, {
    type: "ENTRY_TYPE_FILE",
    bytes: new TextEncoder().encode(JSON.stringify(state)),
  });
}

/**
 * Seeds a forked machine with the service state the source had at capture
 * time. Fake-mode only: a real fork inherits this from copied memory.
 */
export function seedServiceState(
  cluster: Control,
  machineId: string,
  state: ServiceState,
): void {
  writeState(cluster.files(machineId), { ...state });
}

export function fakeServiceExec(): (
  exec: FakeExec,
  files: Map<string, FakeEntry>,
) => Promise<FakeRan> {
  return async (exec, files) => {
    const argv = exec.command;
    if (argv[0] === "true") return { code: 0, output: "" };
    if (argv[0] === "false") return { code: 1, output: "" };
    if (argv[0] === "echo") return { code: 0, output: `${argv.slice(1).join(" ")}\n` };
    if (argv.some((part) => part.includes("forkline-egress-probe"))) {
      // Simulated, and labelled as such: the fake plane has no network.
      return {
        code: 1,
        errors: "egress blocked (simulated by fake harness, not a real request)\n",
      };
    }

    const cliIndex = argv.findIndex((part) => part.endsWith("forkline-service.py"));
    const subcommand =
      cliIndex >= 0 ? argv[cliIndex + 1] : argv[0] === "forkline-service" ? argv[1] : undefined;
    if (subcommand === undefined) {
      return { code: 127, errors: `unknown command: ${argv.join(" ")}\n` };
    }

    const state = readState(files);
    switch (subcommand) {
      case "start": {
        if (state !== undefined) return { code: 0, output: "already running\n" };
        writeState(files, { counter: 0, healthy: false, mode: "broken" });
        return { code: 0, output: "started\n" };
      }
      case "status": {
        if (state === undefined) return { code: 1, errors: "connection refused\n" };
        state.counter += 1;
        writeState(files, state);
        return { code: 0, output: `${JSON.stringify(state)}\n` };
      }
      case "repair": {
        if (state === undefined) return { code: 1, errors: "connection refused\n" };
        state.healthy = true;
        state.mode = "fixed";
        writeState(files, state);
        return { code: 0, output: "repaired\n" };
      }
      case "restart": {
        writeState(files, { counter: 0, healthy: true, mode: "fixed" });
        return { code: 0, output: "restarted\n" };
      }
      case "kill": {
        files.delete(SERVICE_STATE_PATH);
        return { code: 0, output: "killed\n" };
      }
      case "hang": {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 3000);
          timer.unref();
        });
        return { code: 0, output: "awake\n" };
      }
      default:
        return { code: 127, errors: `unknown subcommand: ${subcommand}\n` };
    }
  };
}

export const SERVICE_PY = `import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

state = {"counter": 0, "mode": os.environ.get("SERVICE_MODE", "broken")}


class Handler(BaseHTTPRequestHandler):
    def reply(self, code, payload):
        body = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def snapshot(self):
        return {
            "counter": state["counter"],
            "healthy": state["mode"] == "fixed",
            "mode": state["mode"],
        }

    def do_GET(self):
        if self.path == "/status":
            state["counter"] += 1
            self.reply(200, self.snapshot())
        elif self.path == "/health":
            snap = self.snapshot()
            self.reply(200 if snap["healthy"] else 500, snap)
        else:
            self.reply(404, {"error": "not found"})

    def do_POST(self):
        if self.path == "/repair":
            state["mode"] = "fixed"
            self.reply(200, self.snapshot())
        else:
            self.reply(404, {"error": "not found"})

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    with open("/tmp/forkline-service.pid", "w") as handle:
        handle.write(str(os.getpid()))
    ThreadingHTTPServer(("127.0.0.1", 8080), Handler).serve_forever()
`;

export const SERVICE_CLI_PY = `import json
import os
import shutil
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request

BASE = "http://127.0.0.1:8080"
PIDFILE = "/tmp/forkline-service.pid"


def request(method, path):
    req = urllib.request.Request(BASE + path, method=method)
    try:
        with urllib.request.urlopen(req, timeout=2) as response:
            return response.status, response.read().decode()
    except urllib.error.HTTPError as error:
        return error.code, error.read().decode()


def reachable():
    try:
        request("GET", "/health")
        return True
    except Exception:
        return False


def wait_up():
    for _ in range(50):
        if reachable():
            return True
        time.sleep(0.1)
    return False


def start(mode=None):
    if reachable():
        print("already running")
        return 0
    env = dict(os.environ)
    if mode:
        env["SERVICE_MODE"] = mode
    log = open("/tmp/forkline-service.log", "ab")
    subprocess.Popen(
        [sys.executable, "/app/service.py"],
        stdout=log,
        stderr=log,
        start_new_session=True,
        env=env,
    )
    if not wait_up():
        print("service did not come up", file=sys.stderr)
        return 1
    print("started")
    return 0


def kill():
    try:
        with open(PIDFILE) as handle:
            os.kill(int(handle.read().strip()), signal.SIGTERM)
    except Exception:
        pass
    try:
        os.remove(PIDFILE)
    except Exception:
        pass
    shutil.rmtree("/app/data", ignore_errors=True)
    print("killed")
    return 0


def main():
    command = sys.argv[1] if len(sys.argv) > 1 else ""
    if command == "start":
        return start()
    if command == "status":
        try:
            _, body = request("GET", "/status")
        except Exception:
            print("connection refused", file=sys.stderr)
            return 1
        print(body.strip())
        return 0
    if command == "repair":
        try:
            _, body = request("POST", "/repair")
        except Exception:
            print("connection refused", file=sys.stderr)
            return 1
        print("repaired " + body.strip())
        return 0
    if command == "restart":
        kill()
        time.sleep(0.3)
        return start(mode="fixed")
    if command == "kill":
        return kill()
    if command == "hang":
        time.sleep(30)
        print("awake")
        return 0
    print("unknown subcommand: " + command, file=sys.stderr)
    return 127


if __name__ == "__main__":
    sys.exit(main())
`;
