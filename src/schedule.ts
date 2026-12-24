import { execFileSync, spawnSync } from "node:child_process";
import { resolve } from "node:path";

const TASK = "Resumetron9000";
const MARK = "# resumetron-9000";

interface ScheduleSpec {
  /** Run every N hours, or once a day at `at`. */
  everyHours?: number;
  at?: string; // HH:MM
  home?: string;
}

/** A command for the scheduler: this same Node binary and CLI entry point. */
function runCommand(spec: ScheduleSpec, command = "run"): string {
  const cli = resolve(process.argv[1]);
  const flags = cli.endsWith(".ts") ? "--disable-warning=ExperimentalWarning " : "";
  const home = spec.home ? ` --home "${resolve(spec.home)}"` : "";
  return `"${process.execPath}" ${flags}"${cli}" ${command}${home}`;
}

/**
 * cron starts with almost nothing set, so the command goes through the person's own shell, which
 * loads their PATH and the passwords and keys they set there.
 */
const throughShell = (cmd: string) => `${process.env.SHELL || "/bin/sh"} -ilc '${cmd.replace(/'/g, "'\\''")}'`;

/** Runs the health check the way cron would. Returns what it can't find, or "" when all is well. */
export function checkSchedule(spec: ScheduleSpec): string {
  if (process.platform === "win32") return ""; // Task Scheduler runs with the account's own variables
  const { HOME = "", USER = "", SHELL = "/bin/sh" } = process.env;
  const r = spawnSync("/bin/sh", ["-c", throughShell(runCommand(spec, "doctor"))], { encoding: "utf8", timeout: 180_000, env: { HOME, USER, LOGNAME: USER, SHELL, PATH: "/usr/bin:/bin" } });
  if (r.status === 0) return "";
  return `${r.stdout}`.split("\n").filter((l) => l.startsWith("FIX")).join("\n") || `${r.stderr}`.trim().slice(-400) || "the check didn't finish";
}

/** On Windows a console program opens a window at every run. Started this way it has none. */
const windowless = (cmd: string) => `conhost.exe --headless ${cmd}`;

export function describeSchedule(spec: ScheduleSpec): string {
  const cmd = runCommand(spec);
  if (process.platform === "win32") {
    const when = spec.everyHours ? `/SC HOURLY /MO ${spec.everyHours}` : `/SC DAILY /ST ${spec.at ?? "09:00"}`;
    return `schtasks /Create /F /TN ${TASK} ${when} /TR "${windowless(cmd).replace(/"/g, '\\"')}"`;
  }
  const [h, m] = (spec.at ?? "09:00").split(":");
  const cron = spec.everyHours ? `0 */${spec.everyHours} * * *` : `${Number(m)} ${Number(h)} * * *`;
  // `run` keeps its own rotating daily logs, so cron output is discarded instead of piling up.
  return `${cron} ${throughShell(cmd).replace(/%/g, "\\%")} > /dev/null 2>&1 ${MARK}`;
}

export function installSchedule(spec: ScheduleSpec): string {
  const line = describeSchedule(spec);
  if (process.platform === "win32") {
    const cmd = runCommand(spec);
    const when = spec.everyHours ? ["/SC", "HOURLY", "/MO", String(spec.everyHours)] : ["/SC", "DAILY", "/ST", spec.at ?? "09:00"];
    execFileSync("schtasks", ["/Create", "/F", "/TN", TASK, ...when, "/TR", windowless(cmd)], { stdio: "pipe" });
    return line;
  }
  const current = cronLines().filter((l) => !l.includes(MARK));
  execFileSync("crontab", ["-"], { input: [...current, line, ""].join("\n") });
  return line;
}

export function removeSchedule(): void {
  if (process.platform === "win32") {
    execFileSync("schtasks", ["/Delete", "/F", "/TN", TASK], { stdio: "pipe" });
    return;
  }
  const kept = cronLines().filter((l) => !l.includes(MARK));
  execFileSync("crontab", ["-"], { input: [...kept, ""].join("\n") });
}

function cronLines(): string[] {
  try {
    return execFileSync("crontab", ["-l"], { encoding: "utf8" }).split("\n").filter(Boolean);
  } catch {
    return [];
  }
}
