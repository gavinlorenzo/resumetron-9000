import { execFileSync, spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { shortHash } from "./util.ts";

const MARK = "# resumetron-9000";
/** Each workspace outside the usual place has a schedule of its own. */
const taskName = (home?: string) => `Resumetron9000${home ? `-${shortHash(resolve(home)).slice(0, 6)}` : ""}`;
const homeFlag = (home?: string) => (home ? ` --home "${resolve(home)}"` : "");
const isOurs = (cronLine: string, home?: string) => cronLine.includes(MARK) && (home ? cronLine.includes(homeFlag(home)) : !cronLine.includes(" --home "));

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
  return `"${process.execPath}" ${flags}"${cli}" ${command}${homeFlag(spec.home)}`;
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
  const { everyHours: every, at } = spec;
  if (every !== undefined && !(Number.isInteger(every) && every >= 1 && every <= 23)) throw new Error("--every takes a whole number of hours from 1 to 23");
  if (at !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) throw new Error("--at takes a time from 00:00 to 23:59, such as 09:00");
  const cmd = runCommand(spec);
  if (process.platform === "win32") {
    const when = spec.everyHours ? `/SC HOURLY /MO ${spec.everyHours}` : `/SC DAILY /ST ${spec.at ?? "09:00"}`;
    return `schtasks /Create /F /TN ${taskName(spec.home)} ${when} /TR "${windowless(cmd).replace(/"/g, '\\"')}"`;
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
    dropShared(spec.home);
    execFileSync("schtasks", ["/Create", "/F", "/TN", taskName(spec.home), ...when, "/TR", windowless(cmd)], { stdio: "pipe" });
    keepRunning(taskName(spec.home));
    return line;
  }
  const current = cronLines().filter((l) => !isOurs(l, spec.home));
  execFileSync("crontab", ["-"], { input: [...current, line, ""].join("\n") });
  return line;
}

/** Windows leaves a task out on battery power, and after the computer was off. This one runs anyway, as soon as it can. */
function keepRunning(task: string): void {
  const settings = "New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable";
  execFileSync("powershell.exe", ["-NoProfile", "-Command", `Set-ScheduledTask -TaskName '${task}' -Settings (${settings})`], { stdio: "pipe" });
}

export function removeSchedule(home?: string): void {
  if (process.platform === "win32") {
    dropShared(home);
    try {
      execFileSync("schtasks", ["/Delete", "/F", "/TN", taskName(home)], { stdio: "pipe" });
    } catch {} // there was none
    return;
  }
  const kept = cronLines().filter((l) => !isOurs(l, home));
  execFileSync("crontab", ["-"], { input: [...kept, ""].join("\n") });
}

/** Every workspace used to share one task name. The shared task goes when it is this workspace's. */
function dropShared(home?: string): void {
  if (!home) return;
  try {
    if (execFileSync("schtasks", ["/Query", "/TN", taskName(), "/XML"], { encoding: "utf8", stdio: "pipe" }).includes(resolve(home))) execFileSync("schtasks", ["/Delete", "/F", "/TN", taskName()], { stdio: "pipe" });
  } catch {} // no such task
}

function cronLines(): string[] {
  try {
    return execFileSync("crontab", ["-l"], { encoding: "utf8" }).split("\n").filter(Boolean);
  } catch {
    return [];
  }
}
