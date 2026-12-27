import { execFile } from "node:child_process";
import {
  constants,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rm,
} from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { object } from "./config.ts";

export type Workspace =
  | { mode: "shared" | "readonly" | "overlay" | "empty" | "snapshot" }
  | { mode: "worktree"; base?: string };

// Restores can reuse a previous run's workspace or a private snapshot.
// Never treat the whole profile as a workspace.
export function managedWorkspace(directory: string, cwd: string): boolean {
  if (cwd === join(directory, "workspace")) return true;
  const path = relative(dirname(directory), cwd);
  return /^(?:[0-9a-f-]{36}\/workspace|restore-[a-zA-Z0-9]{6})$/.test(path);
}

export function isWorkspace(value: unknown): value is Workspace {
  if (!object(value)) return false;
  const { mode, base } = value;
  switch (mode) {
    case "shared":
    case "readonly":
    case "overlay":
    case "empty":
    case "snapshot":
      return Object.keys(value).every((key) => key === "mode");
    case "worktree":
      return (
        Object.keys(value).every((key) => key === "mode" || key === "base") &&
        (!("base" in value) ||
          (typeof base === "string" &&
            base.trim().length > 0 &&
            !/^[-\s]|[\0\r\n]/.test(base)))
      );
    default:
      return false;
  }
}

export async function prepareWorkspace(
  directory: string,
  source: string,
  workspace: Workspace,
  plain = false,
): Promise<string> {
  if (!isWorkspace(workspace)) throw new Error("Invalid workspace");
  if (
    workspace.mode === "shared" ||
    workspace.mode === "readonly" ||
    workspace.mode === "overlay"
  )
    return source;

  const run = await realpath(directory);
  const cwd = join(run, "workspace");
  if (workspace.mode === "empty") {
    await mkdir(cwd, { mode: 0o700 });
    return cwd;
  }

  const root = await realpath(source);
  if (root === run || run.startsWith(join(root, sep)))
    throw new Error("Run directory is inside the source workspace");

  const repo = join(run, "baseline.git");
  await mkdir(repo, { mode: 0o700 });
  await git(run, ["init", "--bare", "--template=", repo]);
  await mkdir(cwd, { mode: 0o700 });
  if (workspace.mode === "worktree") {
    const revision = await git(root, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      (workspace.base ?? "HEAD") + "^{commit}",
    ]);
    await git(root, ["worktree", "add", "--detach", cwd, revision.trim()]);
  } else {
    await copySnapshot(root, cwd, plain ? repo : undefined);
  }

  // Keep the starting tree outside the child's checkout. HEAD and both
  // staging areas can move independently of the files we want to publish.
  const options = ["--git-dir=" + repo, "--work-tree=."];
  await git(cwd, [...options, "add", "-f", ...paths]);
  const tree = await git(cwd, [...options, "write-tree"]);
  await git(cwd, [...options, "update-ref", "refs/base", tree.trim()]);
  return cwd;
}

export async function changes(directory: string): Promise<string> {
  const run = await realpath(directory);
  const repo = join(run, "baseline.git");
  const cwd = join(run, "workspace");
  if (!(await lstat(repo).catch(missing))?.isDirectory())
    throw new Error("Changes require a worktree or snapshot workspace");
  if (!(await lstat(cwd)).isDirectory()) throw new Error("Invalid workspace");

  // Intent-to-add lets diff see new files without storing their contents.
  // Each reader gets its own index, including during overlapping requests.
  const temp = await mkdtemp(join(run, "patch-"));
  try {
    const index = join(temp, "index");
    const options = ["--git-dir=" + repo, "--work-tree=."];
    await git(cwd, [...options, "read-tree", "refs/base"], index);
    await git(cwd, [...options, "add", "-N", ...paths], index);
    return await git(
      cwd,
      [
        ...options,
        "diff",
        "--binary",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "refs/base",
        ...paths,
      ],
      index,
      128 * 1024,
    );
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

const paths = [
  "--",
  ".",
  ...[
    ".env",
    ".env.*",
    ".npmrc",
    ".netrc",
    ".git-credentials",
    ".ssh/**",
    ".aws/**",
    ".gnupg/**",
    ".docker/config.json",
    "credentials.json",
    "secrets.json",
    "*.pem",
    "*.key",
    "*.p12",
    "*.pfx",
    "id_rsa",
    "id_ed25519",
  ].map((name) => ":(exclude,glob,icase)**/" + name),
];

async function copySnapshot(root: string, cwd: string, repo?: string) {
  // Snapshot and empty workspaces have no checkout. Use the private
  // empty index to list their files, never a repository above the run.
  const files = await git(root, [
    ...(repo ? ["--git-dir=" + repo, "--work-tree=."] : []),
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
    "--deduplicate",
    ...paths,
  ]);
  for (const name of files.split("\0")) {
    if (!name || name.split("/").includes(".git")) continue;
    const from = resolve(root, name);
    if (!from.startsWith(join(root, sep))) throw new Error("Invalid Git path");
    const info = await lstat(from).catch(missing);
    // A tracked directory can have been replaced by a link in the source.
    if (!info?.isFile() || (await realpath(from)) !== from) continue;
    const to = join(cwd, name);
    await mkdir(dirname(to), { recursive: true });
    await copyFile(from, to, constants.COPYFILE_EXCL);
  }
}

function missing(error: unknown): undefined {
  if (object(error) && (error.code === "ENOENT" || error.code === "ENOTDIR"))
    return undefined;
  throw error;
}

const execute = promisify(execFile);

async function git(
  cwd: string,
  args: string[],
  index?: string,
  limit?: number,
): Promise<string> {
  // Inherited GIT_DIR or GIT_INDEX_FILE can redirect writes to the caller.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  if (index) env.GIT_INDEX_FILE = index;
  env.GIT_NO_LAZY_FETCH = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  // Lossy conversion can select the wrong file or corrupt a patch.
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  try {
    const { stdout } = await execute(
      "git",
      ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args],
      { cwd, env, encoding: "buffer", maxBuffer: limit ?? 32 * 1024 * 1024 },
    );
    return decoder.decode(stdout);
  } catch (error) {
    if (
      limit &&
      object(error) &&
      error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" &&
      Buffer.isBuffer(error.stdout)
    ) {
      const marker = "\n[Patch truncated]";
      const prefix = error.stdout.subarray(0, limit - marker.length);
      return decoder.decode(prefix, { stream: true }) + marker;
    }
    throw error;
  }
}
