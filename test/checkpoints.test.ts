import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { childResult, type ConnectedRun } from "../src/artifacts.ts";
import { checkpoint, restoreCheckpoint } from "../src/checkpoints.ts";
import { prepareSession } from "../src/sessions.ts";

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-checkpoint-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = mkdtempSync(join(root, "project-"));
  const session = SessionManager.create(cwd, root);
  const source = session.getSessionFile();
  assert.ok(source);
  session.appendMessage({ role: "user", content: "first", timestamp: 0 });
  const run: ConnectedRun = {
    version: 1,
    id: randomUUID(),
    owner: "owner",
    name: "agent",
    taskName: "first",
    cwd,
    model: "fixture/model",
    thinking: "high",
    created: 0,
    instance: "fixture",
    rexSession: "session:" + randomUUID(),
    window: null,
    terminal: null,
    cancelled: false,
    delivered: false,
    phase: "running",
    activity: "idle",
    persistent: true,
    sessionFile: source,
    status: null,
    problem: null,
    result: null,
  };
  return { root, run, session, source };
}

test("forks clone saved Pi history without inheriting grants", async (t) => {
  const { root, run, session, source } = fixture(t);
  run.sharedRecord = true;
  run.sendTo = ["parent"];
  run.execution = { backend: "bubblewrap" };
  run.resources = { memoryMiB: 512 };
  run.budget = { turns: 3 };
  run.policy = { tools: ["read"], publish: false, record: "none" };
  run.environment = { flake: "." };
  const original = readFileSync(source);
  const entries = session.getEntries();
  const { id } = await checkpoint(root, run, false);
  assert.deepEqual(readFileSync(source), original);
  session.appendMessage({ role: "user", content: "later", timestamp: 1 });

  const ids = new Set([session.getSessionId()]);
  for (const task of [undefined, "continue"]) {
    const launch = await restoreCheckpoint(root, id, task);
    const selection = launch.piSession;
    assert.ok(selection?.mode === "clone");
    assert.notEqual(selection.source, source);
    assert.deepEqual(launch, {
      cwd: run.cwd,
      model: run.model,
      thinking: run.thinking,
      execution: run.execution,
      resources: run.resources,
      budget: run.budget,
      policy: run.policy,
      persistent: true,
      piSession: selection,
      ...(task && { task }),
    });
    const directory = mkdtempSync(join(root, "fork-"));
    const path = prepareSession(selection, directory, launch.cwd, undefined);
    const fork = SessionManager.open(path, directory);
    assert.deepEqual(fork.getEntries(), entries);
    ids.add(fork.getSessionId());
    fork.appendMessage({ role: "user", content: "fork only", timestamp: 2 });
  }
  assert.equal(ids.size, 3);
});

test("completed runs restore independent dirty workspaces", async (t) => {
  const { root, run, source } = fixture(t);
  const { cwd } = run;
  const git = (...args: string[]) => execFileSync("git", args, { cwd });
  git("init", "-q");
  const tracked = join(cwd, "tracked");
  writeFileSync(tracked, "staged");
  git("add", "tracked");
  writeFileSync(tracked, "dirty");
  writeFileSync(join(cwd, "new"), "untracked");
  writeFileSync(join(cwd, ".gitignore"), "ignored\n");
  writeFileSync(join(cwd, "ignored"), "ignored");
  const before = git("status", "--porcelain");
  delete run.sessionFile;
  const { id } = await checkpoint(
    root,
    {
      ...run,
      persistent: false,
      phase: "finished",
      result: childResult(run.id, "completed", "done", source),
    },
    true,
  );
  assert.deepEqual(git("status", "--porcelain"), before);
  writeFileSync(tracked, "later");
  const first = await restoreCheckpoint(root, id);
  writeFileSync(join(first.cwd, "tracked"), "fork only");
  const second = await restoreCheckpoint(root, id);
  assert.notEqual(first.cwd, second.cwd);
  assert.equal(readFileSync(tracked, "utf8"), "later");
  assert.equal(readFileSync(join(second.cwd, "tracked"), "utf8"), "dirty");
  assert.equal(readFileSync(join(second.cwd, "new"), "utf8"), "untracked");
  assert.ok(!existsSync(join(second.cwd, "ignored")));
});

test("idle agents before their first conversation restore fresh", async (t) => {
  const { root, run } = fixture(t);
  run.sessionFile = join(root, run.id, "session.jsonl");
  run.received = 1;
  const { id } = await checkpoint(root, run, false);
  const launch = await restoreCheckpoint(root, id);
  assert.deepEqual(launch.piSession, { mode: "new" });
  assert.ok(!existsSync(run.sessionFile));
  run.received = 3;
  await assert.rejects(checkpoint(root, run, false), /ENOENT/);
});

test("rejects unsafe runs, invalid IDs and broken history", async (t) => {
  const { root, run, source } = fixture(t);
  await assert.rejects(restoreCheckpoint(root, "../escape"), /ID/);
  await assert.rejects(restoreCheckpoint(root, randomUUID()), /not found/);
  await assert.rejects(
    checkpoint(root, { ...run, remoteHost: "other" }, false),
    /local/,
  );
  await assert.rejects(
    checkpoint(root, { ...run, activity: "working" }, false),
    /idle/,
  );
  await assert.rejects(
    checkpoint(root, { ...run, persistent: false }, false),
    /idle/,
  );
  writeFileSync(source, "invalid");
  await assert.rejects(checkpoint(root, run, false), /session header/);
  assert.deepEqual(readdirSync(join(root, "checkpoints")), []);
});
