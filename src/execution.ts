import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { executable, object } from "./config.ts";

interface Limits {
  cpuPercent?: number;
  memoryMiB?: number;
  swapMiB?: number;
  tasks?: number;
}

export type Execution =
  | { backend: "native" }
  | { backend: "bubblewrap"; writable?: boolean; network?: boolean }
  | { backend: "microvm"; cpus?: number; memoryMiB?: number }
  | ({ backend: "systemd" } & Limits);

interface Context {
  env: NodeJS.ProcessEnv;
  profile: string;
  directory: string;
  cwd: string;
  session: string;
  rexSession: string;
}

// Also validated on the destination, before Pi or TypeBox is available.
export function isExecution(value: unknown): value is Execution {
  if (!object(value)) return false;
  const only = (...keys: string[]) =>
    Object.keys(value).every((key) => key === "backend" || keys.includes(key));
  const integer = (n: unknown, min = 1, max = 2 ** 31 - 1) =>
    n === undefined ||
    (typeof n === "number" && Number.isInteger(n) && n >= min && n <= max);

  switch (value.backend) {
    case "native":
      return only();
    case "bubblewrap":
      return (
        only("writable", "network") &&
        [value.writable, value.network].every(
          (v) => v === undefined || typeof v === "boolean",
        )
      );
    case "microvm":
      return (
        only("cpus", "memoryMiB") &&
        integer(value.cpus, 1, 255) &&
        integer(value.memoryMiB, 512)
      );
    case "systemd":
      return (
        only("cpuPercent", "memoryMiB", "swapMiB", "tasks") &&
        integer(value.cpuPercent) &&
        integer(value.memoryMiB) &&
        integer(value.swapMiB, 0) &&
        integer(value.tasks)
      );
    default:
      return false;
  }
}

// All backends wrap the same argv, including custom Pi launcher arguments.
export function executionCommand(
  execution: Execution | undefined,
  context: Context,
  command: string[],
): string[] {
  if (execution === undefined) return command;
  if (!isExecution(execution)) throw new Error("Invalid execution options");
  if (execution.backend === "native") return command;
  if (process.platform !== "linux")
    throw new Error("Rexlings execution backends require Linux");

  switch (execution.backend) {
    case "systemd":
      return [...scope(context.env, execution), ...command];
    case "bubblewrap":
      return [...sandbox(context, execution), ...command];
    case "microvm":
      return [...guest(context, execution), ...command];
  }
}

function scope(env: NodeJS.ProcessEnv, limits: Limits): string[] {
  const properties: [string, number | undefined, string][] = [
    ["CPUQuota", limits.cpuPercent, "%"],
    ["MemoryMax", limits.memoryMiB, "M"],
    ["MemorySwapMax", limits.swapMiB, "M"],
    ["TasksMax", limits.tasks, ""],
  ];

  return [
    executable("systemd-run", env),
    "--user",
    "--scope",
    "--quiet",
    "--collect",
    "--expand-environment=no",
    ...properties.flatMap(([key, value, unit]) =>
      value === undefined ? [] : [`--property=${key}=${value}${unit}`],
    ),
    "--",
  ];
}

function sandbox(
  { env, profile, directory, cwd, session }: Context,
  options: Extract<Execution, { backend: "bubblewrap" }>,
): string[] {
  const bwrap = executable("bwrap", env);
  const project = realpathSync(cwd);
  const state = realpathSync(profile);
  const inside = (path: string, root: string) =>
    path === root || path.startsWith(join(root, sep));

  if (!options.writable && (inside(state, project) || inside(project, state)))
    throw new Error("Read-only workspace overlaps the writable Pi profile");

  const binds = options.writable ? [project, state] : [state];
  if (!inside(session, profile)) {
    if (!options.writable && inside(session, project))
      throw new Error("Cannot resume a session in a read-only workspace");
    binds.push(session);
  }

  const tmp = join(directory, "tmp");
  mkdirSync(tmp, { mode: 0o700 });

  return [
    bwrap,
    "--die-with-parent",
    "--unshare-all",
    "--ro-bind",
    "/",
    "/",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    ...(options.network !== false ? ["--share-net"] : []),
    ...binds.flatMap((path) => ["--bind", path, path]),
    "--setenv",
    "TMPDIR",
    tmp,
    "--chdir",
    project,
    "--",
  ];
}

function allowedCpus(count: number): number[] {
  const status = readFileSync("/proc/self/status", "utf8");
  const allowed = /^Cpus_allowed_list:\s*([0-9,-]+)/m.exec(status)?.[1];
  const ids: number[] = [];

  for (const range of allowed?.split(",") ?? []) {
    const [start, end = start] = range.split("-");
    for (let i = Number(start); i <= Number(end) && ids.length < count; i++)
      ids.push(i);
    if (ids.length === count) return ids;
  }
  throw new Error("Not enough allowed CPUs for VM");
}

function guest(
  { env, directory, cwd, profile, session, rexSession }: Context,
  options: Extract<Execution, { backend: "microvm" }>,
): string[] {
  const muvm = executable("muvm", env);
  const tool = executable("env", env);
  const ids = allowedCpus(options.cpus ?? 1);

  // muvm joins a live VM via XDG_RUNTIME_DIR. Use a fresh directory
  // and short relative socket names even in deeply nested Pi profiles.
  const runtime = join(directory, "vm");
  mkdirSync(runtime, { mode: 0o700 });

  return [
    executable("node", env),
    fileURLToPath(new URL("vm.ts", import.meta.url)),
    profile,
    directory,
    session,
    rexSession,
    tool,
    "-C",
    runtime,
    "XDG_RUNTIME_DIR=.",
    muvm,
    "--gpu-mode=software",
    "--mem=" + (options.memoryMiB ?? 2048),
    "--cpu-list=" + ids.join(","),
    "--env=REX_BLOCK",
    "--env=PI_REXLINGS_VM_SESSION",
    "--env=TERM",
    "-i",
    "-t",
    "--",
    tool,
    "-C",
    cwd,
    ...(env.HOME ? ["HOME=" + env.HOME] : []),
  ];
}
