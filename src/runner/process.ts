import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

function signalGroup(pid: number, signal: NodeJS.Signals | 0) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

// Descendants can outlive the leader, even with no inherited stdio.
async function terminate(pid: number) {
  if (!signalGroup(pid, "SIGTERM")) return;
  for (let i = 0; i < 10; i++) {
    await delay(50);
    if (!signalGroup(pid, 0)) return;
  }
  signalGroup(pid, "SIGKILL");
}

export async function execute(
  executable: string, args: string[], cwd: string, prompt: string,
  signal: AbortSignal, parse: (line: string) => void,
) {
  signal.throwIfAborted();
  const child = spawn(executable, args, {
    cwd, detached: true,
    env: { PATH: process.env.PATH, HOME: cwd, CODEX_HOME: cwd, OTEL_BLRP_SCHEDULE_DELAY: "50" },
    stdio: ["pipe", "pipe", "ignore"],
  });
  let cleanup: Promise<void> | undefined;
  const stop = () => {
    if (child.pid) cleanup ??= terminate(child.pid);
  };
  signal.addEventListener("abort", stop, { once: true });
  child.once("exit", stop);
  let failed = false;
  function fail() {
    failed = true;
    stop();
  }
  const closed = new Promise<number | null>(resolve => {
    child.on("error", fail);
    child.once("close", resolve);
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on("error", fail);
  lines.on("line", line => {
    if (failed || !line.trim()) return;
    try {
      parse(line);
    } catch {
      fail();
    }
  });
  child.stdin.on("error", fail);
  child.stdin.end(prompt);
  try {
    const code = await closed;
    if (failed || code !== 0) throw new Error("Codex execution failed");
  } finally {
    signal.removeEventListener("abort", stop);
    lines.close();
    stop();
    await cleanup;
  }
}
