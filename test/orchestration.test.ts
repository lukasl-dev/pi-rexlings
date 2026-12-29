import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  childResult,
  type ConnectedRun,
  type FinishedRun,
} from "../src/artifacts.ts";
import { launchOptions } from "../src/options.ts";
import { Routing } from "../src/routing.ts";
import { enqueue, saveAnswer, taskStatus, taskText } from "../src/tasks.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rex-orchestration-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("routes survive reload and reject cycles without losing edges", (t) => {
  const root = fixture(t);
  const table = new Routing(root);
  const a = randomUUID();
  const b = randomUUID();
  const c = randomUUID();
  table.group("review", [a, b, a]);
  table.subscribe({
    source: a,
    target: b,
    events: ["completed", "artifact_published"],
  });
  table.subscribe({ source: b, target: c, events: ["help"] });
  const recovered = new Routing(root);
  recovered.load();
  assert.deepEqual(recovered.members("review"), [a, b]);
  assert.throws(
    () => recovered.subscribe({ source: c, target: a, events: ["failed"] }),
    /cycle/,
  );
  assert.deepEqual(recovered.targets(a, "completed", true), [b]);
  assert.deepEqual(recovered.targets(a, "failed", false), []);
  assert.deepEqual(recovered.targets(a, "failed", true), [b]);
  recovered.subscribe({ source: a, target: b, events: [] });
  recovered.group("review", []);
  assert.throws(() => recovered.members("review"), /Unknown/);
  assert.deepEqual(recovered.targets(a, "completed", true), []);
});

test("task IDs select separate durable answers and queues are bounded", (t) => {
  const root = fixture(t);
  const run: ConnectedRun = {
    id: randomUUID(),
    version: 1,
    owner: "test",
    name: "moss-fox",
    taskName: "",
    cwd: root,
    model: "test/model",
    thinking: "off",
    created: 0,
    instance: "local",
    rexSession: "session:" + randomUUID(),
    window: null,
    terminal: null,
    cancelled: false,
    delivered: false,
    phase: "running",
    activity: "idle",
    persistent: true,
    status: null,
    problem: null,
    result: null,
  };
  assert.throws(() => taskText(root, "../run"), /Invalid/);
  assert.throws(() => taskStatus(root, run, randomUUID()), /Unknown/);
  assert.throws(() => enqueue(root, run, " ", 1), /Invalid/);
  assert.throws(() => enqueue(root, run, "task", 0.5), /Invalid/);
  const first = enqueue(root, run, "one", 1);
  run.queue = first.queue;
  const second = enqueue(root, run, "two", 1);
  assert.deepEqual(
    second.queue.map((q) => q.id),
    [first.id, second.id],
  );
  const answer = {
    ...childResult(run.id, "completed", "done"),
    assignment: first.id,
  };
  saveAnswer(root, answer);
  saveAnswer(root, answer);
  assert.deepEqual(taskStatus(root, run, first.id).result, answer);
  assert.equal(taskStatus(root, run, second.id).phase, "queued");

  const lostResult = childResult(
    run.id,
    "lost",
    "Original Rex instance is gone",
  );
  const finished: FinishedRun = {
    ...run,
    phase: "finished",
    assignment: second.id,
    result: lostResult,
  };
  assert.deepEqual(taskStatus(root, finished, first.id).result, answer);
  assert.equal(taskStatus(root, finished, second.id).phase, "lost");
  assert.deepEqual(taskStatus(root, finished, second.id).result, lostResult);

  const third = enqueue(root, run, "three", 0);
  const queuedAfterFinish = taskStatus(root, finished, third.id);
  assert.equal(queuedAfterFinish.phase, "cancelled");
  assert.equal(queuedAfterFinish.result, undefined);

  run.queue = Array.from({ length: 128 }, () => ({
    id: randomUUID(),
    priority: 0,
  }));
  assert.throws(() => enqueue(root, run, "overflow", 2), /full/);
});

test("workspace constraints never silently downgrade", () => {
  const workspace = { mode: "overlay" } as const;
  assert.deepEqual(launchOptions({ workspace }).execution, {
    backend: "bubblewrap",
  });
  assert.throws(
    () =>
      launchOptions({
        workspace,
        execution: { backend: "bubblewrap", scope: "workload" },
      }),
    /lifetime/,
  );
  assert.throws(
    () =>
      launchOptions({
        workspace: { mode: "readonly" },
        execution: { backend: "native" },
      }),
    /Bubblewrap/,
  );
});
