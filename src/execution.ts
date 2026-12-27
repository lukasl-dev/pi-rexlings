import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { executable, object } from "./config.ts";
import { managedWorkspace } from "./workspace.ts";

interface Limits {
  memoryMiB?: number;
  swapMiB?: number;
  tasks?: number;
}

export interface Resources extends Limits {
  cpu?: number;
}

export interface Environment {
  flake: string;
  locked?: boolean;
}

export type Execution =
  | { backend: "native" }
  | {
      backend: "bubblewrap";
      writable?: boolean;
      network?: boolean;
      scope?: "agent" | "workload";
    }
  | { backend: "microvm"; cpus?: number; memoryMiB?: number }
  | ({ backend: "systemd"; cpuPercent?: number } & Limits);

interface Context {
  env: NodeJS.ProcessEnv;
  profile: string;
  directory: string;
  cwd: string;
  session: string;
  rexSession: string;
  overlay?: boolean;
  resources?: Resources;
  environment?: Environment;
}

// Also validated on the destination, before Pi or TypeBox is available.
export function isExecution(value: unknown): value is Execution {
  if (!object(value)) return false;
  const only = (...keys: string[]) =>
    Object.keys(value).every((key) => key === "backend" || keys.includes(key));
  switch (value.backend) {
    case "native":
      return only();
    case "bubblewrap":
      return (
        only("writable", "network", "scope") &&
        (value.scope === undefined ||
          value.scope === "agent" ||
          value.scope === "workload") &&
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
        validLimits(value)
      );
    default:
      return false;
  }
}

const maxInt32 = 2 ** 31 - 1;

function integer(n: unknown, min = 1, max = maxInt32) {
  return (
    n === undefined ||
    (typeof n === "number" && Number.isInteger(n) && n >= min && n <= max)
  );
}

function validLimits(value: Record<string, unknown>) {
  return (
    integer(value.memoryMiB) &&
    integer(value.swapMiB, 0) &&
    integer(value.tasks)
  );
}

export function isResources(value: unknown): value is Resources {
  if (!object(value)) return false;
  const { cpu } = value;
  return (
    Object.values(value).some((n) => n !== undefined) &&
    Object.keys(value).every((key) =>
      ["cpu", "memoryMiB", "swapMiB", "tasks"].includes(key),
    ) &&
    (cpu === undefined ||
      (typeof cpu === "number" && cpu >= 0.001 && cpu * 100 <= maxInt32)) &&
    validLimits(value)
  );
}

export function isEnvironment(value: unknown): value is Environment {
  return (
    object(value) &&
    Object.keys(value).every((key) => key === "flake" || key === "locked") &&
    typeof value.flake === "string" &&
    value.flake.length > 0 &&
    value.flake.trim() === value.flake &&
    !value.flake.startsWith("-") &&
    !/[\0\r\n]/.test(value.flake) &&
    (value.locked === undefined || typeof value.locked === "boolean")
  );
}

// All backends wrap the same argv, including custom Pi launcher arguments.
export function executionCommand(
  execution: Execution | undefined,
  context: Context,
  command: string[],
): string[] {
  const { env, resources, environment } = context;
  if (execution !== undefined && !isExecution(execution))
    throw new Error("Invalid execution options");
  if (resources !== undefined && !isResources(resources))
    throw new Error("Invalid resources");
  if (environment !== undefined && !isEnvironment(environment))
    throw new Error("Invalid environment");
  if (execution?.backend === "systemd" && resources)
    throw new Error("Cannot combine systemd execution and resources");
  if (
    process.platform !== "linux" &&
    (resources || (execution && execution.backend !== "native"))
  )
    throw new Error("Rexlings execution backends require Linux");

  const prefix: string[] = [];
  if (resources) {
    // systemd accepts at most two decimal places in a percentage.
    const percent =
      resources.cpu === undefined
        ? undefined
        : Number((resources.cpu * 100).toFixed(2));
    prefix.push(...scope(env, resources, percent));
  }
  switch (execution?.backend) {
    case "systemd":
      prefix.push(...scope(env, execution, execution.cpuPercent));
      break;
    case "bubblewrap":
      if (execution.scope === "workload") executable("bwrap", env);
      else prefix.push(...sandbox(context, execution));
      break;
    case "microvm":
      prefix.push(...guest(context, execution));
      break;
  }
  if (environment) {
    prefix.push(
      executable("nix", env),
      "develop",
      "--no-write-lock-file",
      ...(environment.locked === false ? [] : ["--no-update-lock-file"]),
      environment.flake,
      "--command",
    );
  }
  return prefix.length ? [...prefix, ...command] : command;
}

function scope(
  env: NodeJS.ProcessEnv,
  limits: Limits,
  cpuPercent?: number,
): string[] {
  const properties: [string, number | undefined, string][] = [
    ["CPUQuota", cpuPercent, "%"],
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
  { env, profile, directory, cwd, session, overlay }: Context,
  options: Extract<Execution, { backend: "bubblewrap" }>,
): string[] {
  const bwrap = executable("bwrap", env);
  const project = realpathSync(cwd);
  const state = realpathSync(profile);
  const inside = (path: string, root: string) =>
    path === root || path.startsWith(join(root, sep));

  const managed = managedWorkspace(realpathSync(directory), project);
  if (
    !options.writable &&
    (inside(state, project) || (inside(project, state) && !managed))
  )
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
    // Linux ties the parent-death signal to the spawning thread. A Rex
    // worker can retire while the terminal is live. Keep a waiting parent.
    "/bin/sh",
    "-c",
    '"$@"; exit $?',
    "rexlings",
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
    ...(overlay
      ? ["--overlay-src", project, "--tmp-overlay", project]
      : managed && !options.writable
        ? ["--ro-bind", project, project]
        : []),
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
