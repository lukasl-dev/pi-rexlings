import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { promisify } from "node:util";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type BashOperations,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { agentDirectory, executable } from "./config.ts";
import { managedWorkspace } from "./workspace.ts";

const exec = promisify(execFile);

const systemPaths = [
  "/usr",
  "/bin",
  "/lib",
  "/lib64",
  "/nix/store",
  "/run/current-system/sw",
  "/etc/ssl/certs",
  "/etc/resolv.conf",
  "/etc/hosts",
];

interface Workload {
  network?: boolean;
  writable?: boolean;
}

export function installWorkload(pi: ExtensionAPI, options: Workload): void {
  const cwd = process.cwd();
  // Pi can continue without an extension whose factory throws. Install
  // failing overrides instead of falling back to host operations.
  let workload: ReturnType<typeof bubblewrap>;
  try {
    workload = bubblewrap(cwd, options);
  } catch (error) {
    const fail = async (): Promise<never> => {
      throw error;
    };
    workload = {
      bash: { exec: fail },
      files: { access: fail, readFile: fail, mkdir: fail, writeFile: fail },
    };
  }

  const { bash, files } = workload;
  pi.registerTool(
    createBashToolDefinition(cwd, {
      operations: bash,
      exposeSessionEnvironment: false,
    }),
  );
  pi.on("user_bash", () => ({ operations: bash }));
  pi.registerTool({
    ...createReadToolDefinition(cwd, { operations: files }),
    description: "Read a text file. Use offset and limit to select lines.",
  });

  // Pi's edit preview reads the file on the host before tool_call. Keep
  // the resulting diff but suppress the speculative read, even if blocked.
  const edit = createEditToolDefinition(cwd, { operations: files });
  pi.registerTool({
    ...edit,
    renderCall(args, theme, context) {
      return edit.renderCall!(args, theme, { ...context, argsComplete: false });
    },
  });
  pi.registerTool(createWriteToolDefinition(cwd, { operations: files }));

  // Filter discovery without broadening the child's policy. A later
  // activation or a nested call still passes through tool_call. In
  // particular, grep runs local rg and rex_publish copies host paths.
  const allowed = new Set([
    "bash",
    "read",
    "caller_ping",
    "rex_record",
    "rex_message",
    "rex_submit",
    ...(options.writable ? ["write", "edit"] : []),
  ]);
  pi.on("session_start", () => {
    pi.setActiveTools(pi.getActiveTools().filter((name) => allowed.has(name)));
  });
  pi.on("tool_call", ({ toolName }) => {
    if (!allowed.has(toolName))
      return { block: true, reason: "Not a workload tool: " + toolName };
  });
}

function bubblewrap(cwd: string, options: Workload) {
  if (process.platform !== "linux") throw new Error("Workloads require Linux");

  const profile = agentDirectory();
  const state = existsSync(profile) ? realpathSync(profile) : profile;
  const run = process.env.PI_REXLINGS_RUN_DIR;
  const managed = run && managedWorkspace(realpathSync(run), cwd);
  const inside = (path: string, root: string) =>
    path === root || path.startsWith(join(root, sep));
  if (
    inside(state, cwd) ||
    (inside(cwd, state) && !managed) ||
    systemPaths.some((path) => inside(state, path))
  )
    throw new Error("Workload overlaps the Pi profile");

  const bwrap = realpathSync(executable("bwrap"));
  if (inside(bwrap, cwd)) throw new Error("Untrusted bwrap in workspace");

  const args = [
    "--die-with-parent",
    "--new-session",
    "--unshare-all",
    ...(options.network !== false ? ["--share-net"] : []),
    ...systemPaths.flatMap((path) => ["--ro-bind-try", path, path]),
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--dir",
    "/tmp/home",
    options.writable ? "--bind" : "--ro-bind",
    ".",
    cwd,
    "--chdir",
    cwd,
    "--",
    "bash",
    "--noprofile",
    "--norc",
    "-c",
    "--",
  ];
  // Preserve Nix toolchains, not provider credentials or shell hooks.
  const nix =
    process.env.PATH?.split(":").filter(
      (p) => p.startsWith("/nix/store/") && !p.includes("/.."),
    ) ?? [];
  const env = {
    PATH: [...nix, "/run/current-system/sw/bin", "/usr/bin", "/bin"].join(":"),
    HOME: "/tmp/home",
    LANG: "C.UTF-8",
  };

  const bash: BashOperations = {
    async exec(command, _cwd, { signal, timeout, onData }) {
      if (signal?.aborted) throw new Error("aborted");
      if (
        timeout !== undefined &&
        (!Number.isFinite(timeout) ||
          timeout <= 0 ||
          timeout * 1000 > 2 ** 31 - 1)
      )
        throw new Error("Invalid timeout");

      const child = spawn(bwrap, [...args, command], {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      const kill = () => child.kill("SIGKILL");
      signal?.addEventListener("abort", kill);
      const timer = timeout && setTimeout(kill, timeout * 1000);
      try {
        await once(child, "close");
        if (signal?.aborted) throw new Error("aborted");
        if (child.killed && timeout) throw new Error("timeout:" + timeout);
        return { exitCode: child.exitCode };
      } finally {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", kill);
      }
    },
  };

  // Pass paths as positional parameters and content on stdin, never as
  // shell syntax. Bound buffered reads, including special files via links.
  async function file(command: string, path: string, content?: string) {
    const result = exec(bwrap, [...args, command, "--", path], {
      cwd,
      env,
      encoding: "buffer",
      maxBuffer: 16 * 1024 * 1024,
      timeout: 30_000,
      killSignal: "SIGKILL",
    });
    // A failed redirection can close stdin early. Report the process error.
    result.child.stdin?.on("error", () => {}).end(content);
    return (await result).stdout;
  }

  const files = {
    async access(path: string) {
      await file('test -f "$1" && test -r "$1"', path);
    },
    readFile: (path: string) => file('cat -- "$1"', path),
    async mkdir(path: string) {
      await file('mkdir -p -- "$1"', path);
    },
    async writeFile(path: string, content: string) {
      await file('[[ ! -L $1 ]] && cat > "$1"', path, content);
    },
  };

  return { bash, files };
}
