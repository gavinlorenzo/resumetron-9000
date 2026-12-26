import { spawn } from "node:child_process";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";

/** Set for the process that does the work of a run, so it doesn't start another. */
export const WORKER = "RESUMETRON_WORKER";

/**
 * Does a run in a process of its own, and starts it once more if that process dies partway. Node
 * itself can crash, and nothing inside it can say so. A run that ended by itself, well or badly, has
 * always let go of its lock. Returns the exit code.
 */
export async function supervise(root: string, args: string[], log: (s: string) => void): Promise<number> {
  const lock = join(root, "run.lock");
  let stopped = false; // Ctrl+C reaches both processes
  const stop = () => void (stopped = true);
  process.on("SIGINT", stop);
  try {
    for (let left = 1; ; left--) {
      const child = spawn(process.execPath, args, { stdio: "inherit", windowsHide: true, env: { ...process.env, [WORKER]: "1" } });
      const [code, signal] = await new Promise<[number | null, string | null]>((resolve, reject) => child.once("error", reject).once("exit", (c, s) => resolve([c, s])));
      const died = existsSync(lock) && JSON.parse(readFileSync(lock, "utf8")).pid === child.pid;
      if (!died) return code ?? 1;
      unlinkSync(lock);
      if (stopped) return 1;
      const how = ` (${signal ?? `code 0x${((code ?? 0) >>> 0).toString(16)}`})`;
      log(left ? `The run crashed partway${how}. Starting it again: it carries on from where it was, and nothing is sent twice.` : `The run crashed a second time${how}. The next one carries on from here.`);
      if (!left) return 1;
    }
  } finally {
    process.off("SIGINT", stop);
  }
}
