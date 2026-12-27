import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isBudget, readUsage, watchUsage, type Budget } from "../src/usage.ts";

function fixture(t: TestContext, budget?: Budget) {
  const directory = mkdtempSync(join(tmpdir(), "rex-usage-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ["Date", "setInterval"] });
  const actions: string[] = [];
  const ctx = {
    abort: () => actions.push("abort"),
    shutdown: () => actions.push("shutdown"),
  };
  type Handler = (event: unknown, context: typeof ctx) => void;
  const handlers = new Map<string, Handler>();
  const pi = {
    on(name: string, handler: Handler) {
      handlers.set(name, handler);
    },
  } as unknown as ExtensionAPI;
  watchUsage(pi, directory, budget, (reason) => actions.push(reason));
  function emit(type: string, event = {}) {
    const handler = handlers.get(type);
    assert.ok(handler, type);
    handler({ type, ...event }, ctx);
  }
  return {
    emit,
    actions,
    path: join(directory, "usage.json"),
    read: () => readUsage(directory),
  };
}

const usage = {
  input: 5,
  output: 4,
  cacheRead: 3,
  cacheWrite: 2,
  totalTokens: 14,
  cost: { total: 0.125 },
};

test("budgets accept only known, positive limits", () => {
  assert.ok(isBudget({}));
  assert.ok(
    isBudget({
      turns: 2,
      toolCalls: 1,
      durationSeconds: 30,
      idleSeconds: 5,
      costUsd: 0.01,
    }),
  );
  for (const invalid of [
    null,
    [],
    { cost: 1 },
    { costUsd: Infinity },
    { costUsd: NaN },
    { durationSeconds: 2 ** 31 },
    { turns: 0 },
    { toolCalls: 1.5 },
    { idleSeconds: "3" },
    { turns: -1 },
  ])
    assert.equal(isBudget(invalid), false);
});

test("only final bills count, including tools; no private data", (t) => {
  const { emit, read, path } = fixture(t);
  assert.equal(read(), undefined);
  emit("agent_start");
  emit("message_end", { message: { role: "user", content: "secret" } });
  const message = { role: "assistant", usage, content: "secret" };
  emit("message_update", { message });
  emit("message_end", { message });
  emit("tool_execution_start", { toolName: "bash", args: { cmd: "secret" } });
  emit("tool_execution_end", {
    durationMs: 42,
    result: "secret",
    isError: true,
  });
  emit("message_end", { message: { role: "toolResult", usage } });
  emit("turn_end", { message });
  emit("agent_settled");

  const totals = read();
  assert.ok(totals);
  assert.equal(totals.turns, 1);
  assert.equal(totals.toolCalls, 1);
  assert.equal(totals.toolErrors, 1);
  assert.equal(totals.toolDurationMs, 42);
  assert.equal(totals.inputTokens, 10);
  assert.equal(totals.outputTokens, 8);
  assert.equal(totals.cacheReadTokens, 6);
  assert.equal(totals.cacheWriteTokens, 4);
  assert.equal(totals.totalTokens, 28);
  assert.equal(totals.costUsd, 0.25);
  assert.ok(totals.cpuMs >= 0 && totals.peakRssBytes > 0);
  assert.doesNotMatch(readFileSync(path, "utf8"), /secret/);

  for (const bad of [{ turns: -1 }, { stall: "secret" }, { args: {} }]) {
    writeFileSync(path, JSON.stringify({ ...totals, ...bad }));
    assert.equal(read(), undefined);
  }
  writeFileSync(path, "{");
  assert.equal(read(), undefined);
});

test("repetition, failures and silence only diagnose stalls", (t) => {
  const { emit, read, actions } = fixture(t);
  emit("agent_start");
  function call(n: number, isError: boolean) {
    emit("tool_execution_start", { toolName: "read", args: { n } });
    emit("tool_execution_end", { isError });
  }
  for (let i = 0; i < 3; i++) call(0, false);
  assert.equal(read()?.stall, "repeated calls");
  for (let i = 1; i <= 3; i++) call(i, true);
  assert.equal(read()?.stall, "repeated errors");
  call(4, false);
  assert.equal(read()?.stall, undefined);
  t.mock.timers.tick(120_000);
  assert.equal(read()?.stall, "idle");
  emit("session_shutdown");
  const final = read();
  t.mock.timers.tick(5000);
  assert.deepEqual(read(), final);
  assert.deepEqual(actions, []);
});

for (const [limit, event, fields] of [
  ["turns", "turn_end", {}],
  ["toolCalls", "tool_execution_end", { isError: false }],
  ["costUsd", "message_end", { message: { role: "assistant", usage } }],
] as const) {
  test(limit + " stops once at the boundary", (t) => {
    const max = limit === "costUsd" ? 0.25 : 2;
    const { emit, actions, read } = fixture(t, { [limit]: max });
    emit("agent_start");
    emit(event, fields);
    assert.deepEqual(actions, []);
    emit(event, fields);
    emit(event, fields);
    emit("agent_settled");
    emit("session_shutdown");
    assert.equal(read()?.limit, limit);
    assert.deepEqual(actions, [
      "Run budget reached: " + limit + "=" + max,
      "abort",
      "shutdown",
    ]);
  });
}

test("active time spans retries but excludes settled waits", (t) => {
  const { emit, read, actions } = fixture(t, { durationSeconds: 3 });
  emit("agent_start");
  t.mock.timers.tick(1000);
  emit("agent_start");
  t.mock.timers.tick(1000);
  emit("agent_settled");
  t.mock.timers.tick(5000);
  assert.equal(read()?.durationMs, 2000);
  assert.deepEqual(actions, []);
  emit("agent_start");
  t.mock.timers.tick(1000);
  assert.equal(read()?.limit, "durationSeconds");
  assert.equal(actions.length, 3);
});

test("streaming output resets idle time, not the duration", (t) => {
  const { emit, actions, read } = fixture(t, { idleSeconds: 2 });
  emit("agent_start");
  t.mock.timers.tick(1000);
  emit("message_update");
  t.mock.timers.tick(1000);
  emit("tool_execution_update");
  t.mock.timers.tick(1000);
  assert.deepEqual(actions, []);
  t.mock.timers.tick(1000);
  assert.equal(read()?.limit, "idleSeconds");
  assert.equal(read()?.durationMs, 4000);
  assert.equal(read()?.idleMs, 2000);
  t.mock.timers.tick(3000);
  assert.equal(actions.length, 3);
});
