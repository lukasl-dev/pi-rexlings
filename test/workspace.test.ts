import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { changes, isWorkspace, prepareWorkspace } from "../src/workspace.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" },
  });
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "rex workspace-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "project");
  const run = join(root, "run");
  await mkdir(run);
  await mkdir(source);
  return { source, run };
}

test("only worktrees accept a base revision", () => {
  assert.ok(isWorkspace({ mode: "worktree", base: "feature/test~1" }));
  for (const base of [1, null, "", "  ", "--help", "a\0b", "HEAD\n"]) {
    assert.ok(!isWorkspace({ mode: "worktree", base }));
  }
  assert.ok(!isWorkspace({ mode: "snapshot", base: "main" }));
  assert.ok(!isWorkspace({ mode: "readonly", writable: true }));
  assert.ok(!isWorkspace({ mode: "unknown" }));
});

test("shared and readonly reuse the source; empty starts fresh", async (t) => {
  const { source, run } = await fixture(t);
  for (const mode of ["shared", "readonly"] as const)
    assert.equal(await prepareWorkspace(run, source, { mode }), source);
  assert.deepEqual(await readdir(run), []);
  const cwd = await prepareWorkspace(run, source, { mode: "empty" });
  assert.notEqual(cwd, source);
  assert.deepEqual(await readdir(cwd), []);
  await writeFile(join(cwd, "keep"), "data");
  await assert.rejects(prepareWorkspace(run, source, { mode: "empty" }));
  assert.deepEqual(await readdir(cwd), ["keep"]);
  await assert.rejects(changes(run), /worktree or snapshot/);
});

test("snapshot patches apply to the dirty source, not its index", async (t) => {
  const { source, run } = await fixture(t);
  git(source, "init", "-q");
  await writeFile(join(source, ".gitignore"), "ignored\n");
  await writeFile(join(source, "tracked"), "staged\n");
  await mkdir(join(source, "folder"));
  await writeFile(join(source, "folder", "outside"), "original");
  await writeFile(join(source, "deleted"), "gone");
  git(source, "add", ".");
  await rm(join(source, "folder"), { recursive: true });
  await writeFile(join(run, "outside"), "private");
  await symlink(run, join(source, "folder"));
  await writeFile(join(source, "tracked"), "dirty\n");
  await rm(join(source, "deleted"));
  await writeFile(join(source, "new\nfile"), "untracked\n");
  await writeFile(join(source, "ignored"), "private");
  await writeFile(join(source, ".env.local"), "private");
  await symlink(join(source, "ignored"), join(source, "link"));

  const cwd = await prepareWorkspace(run, source, { mode: "snapshot" });
  assert.deepEqual((await readdir(cwd)).sort(), [
    ".gitignore",
    "new\nfile",
    "tracked",
  ]);
  assert.equal(await changes(run), "");
  await writeFile(join(cwd, "tracked"), "child\n");
  await rm(join(cwd, "new\nfile"));
  await writeFile(join(cwd, "added"), "created\n");
  await writeFile(join(cwd, "ignored"), "private");
  await writeFile(join(cwd, ".env"), "private");

  const [patch, concurrent] = await Promise.all([changes(run), changes(run)]);
  assert.equal(concurrent, patch);
  assert.match(patch, /-dirty\n\+child/);
  assert.match(patch, /-untracked/);
  assert.match(patch, /\+created/);
  assert.doesNotMatch(patch, /private|staged/);
  assert.equal(await readFile(join(source, "tracked"), "utf8"), "dirty\n");
  assert.equal(git(source, "show", ":tracked"), "staged\n");
  const file = join(run, "changes.patch");
  await writeFile(file, patch);
  git(source, "apply", "--check", file);
});

test("worktrees detach at the base and keep child staging", async (t) => {
  const { source, run } = await fixture(t);
  git(source, "init", "-q");
  git(source, "config", "user.name", "Test");
  git(source, "config", "user.email", "test@example.org");
  for (const text of ["initial", "later"]) {
    await writeFile(join(source, "file"), text + "\n");
    git(source, "add", "file");
    git(source, "commit", "-qm", text);
  }
  await writeFile(join(source, "file"), "dirty\n");
  const cwd = await prepareWorkspace(run, source, {
    mode: "worktree",
    base: "HEAD~1",
  });
  assert.equal(git(cwd, "branch", "--show-current"), "");
  assert.equal(await changes(run), "");
  await writeFile(join(cwd, "file"), "staged\n");
  git(cwd, "add", "file");
  await writeFile(join(cwd, "file"), "final\n");
  await writeFile(join(cwd, "extra"), "new\n");
  const status = git(cwd, "status", "--porcelain");
  const patch = await changes(run);
  assert.match(patch, /-initial\n\+final/);
  assert.match(patch, /\+new/);
  assert.equal(git(cwd, "status", "--porcelain"), status);
  assert.equal(git(cwd, "show", ":file"), "staged\n");
  assert.equal(await readFile(join(source, "file"), "utf8"), "dirty\n");
});

test("oversized patches are visibly truncated", async (t) => {
  const { source, run } = await fixture(t);
  git(source, "init", "-q");
  const cwd = await prepareWorkspace(run, source, { mode: "snapshot" });
  await writeFile(join(cwd, "big"), "é".repeat(200_000));
  const patch = await changes(run);
  assert.ok(Buffer.byteLength(patch) <= 128 * 1024);
  assert.match(patch, /^diff --git/);
  assert.doesNotMatch(patch, /\uFFFD/);
  assert.match(patch, /truncated/);
});

test("snapshot rejects nested runs even via a symlink", async (t) => {
  const { source, run } = await fixture(t);
  await symlink(source, join(run, "alias"));
  await assert.rejects(
    prepareWorkspace(source, join(run, "alias"), { mode: "snapshot" }),
    /inside the source/,
  );
  assert.deepEqual(await readdir(source), []);
});
