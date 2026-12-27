import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  installPolicy,
  isPolicy,
  isResultSpec,
  type Policy,
  type ResultSpec,
} from "../src/policy.ts";

const result = {
  schema: {
    type: "object",
    properties: {
      status: { type: "string", enum: ["ok", "failed"] },
      counts: { type: "array", items: { type: "integer" } },
      note: { type: "string" },
    },
    required: ["status", "counts"],
    additionalProperties: false,
  },
};

test("policy rejects misspelled grants and malformed tool lists", () => {
  assert.ok(isPolicy({}));
  assert.ok(isPolicy({ tools: ["read"], publish: false, record: "read" }));
  assert.ok(isPolicy({ tools: [] }));
  for (const bad of [
    null,
    [],
    { tool: [] },
    { tools: "read" },
    { tools: [""] },
    { tools: [false] },
    { publish: "false" },
    { record: "append" },
  ])
    assert.equal(isPolicy(bad), false);
});

test("result specs need bounded object schemas with valid children", () => {
  assert.ok(isResultSpec(result));
  for (const schema of [
    null,
    [],
    {},
    { type: "string" },
    { type: "object", required: ["missing"] },
    { type: "object", properties: { x: { type: "array" } } },
    { type: "object", properties: { x: { $ref: "#" } } },
    { type: "object", description: "é".repeat(9000) },
  ])
    assert.equal(isResultSpec({ schema }), false);
});

interface Submit {
  name: string;
  parameters: unknown;
  execute(id: string, args: unknown): Promise<{ terminate: boolean }>;
}

function setup(policy?: Policy, spec?: ResultSpec) {
  const active = ["read", "bash", "caller_ping"];
  const handlers = new Map<string, (event: { toolName: string }) => unknown>();
  let tool: Submit | undefined;
  const pi = {
    on: handlers.set.bind(handlers),
    getActiveTools: () => active,
    setActiveTools(names: string[]) {
      active.splice(0, active.length, ...names);
    },
    registerTool(definition: Submit) {
      tool = definition;
      active.push(tool.name);
    },
  } as unknown as ExtensionAPI;
  const get = installPolicy(pi, policy, spec);
  const emit = (event: string, toolName = "") =>
    handlers.get(event)?.({ toolName });
  emit("session_start");
  return { active, emit, get, tool };
}

test("without a tool list, Pi keeps its defaults", () => {
  const { active, emit, get, tool } = setup();
  assert.deepEqual(active, ["read", "bash", "caller_ping"]);
  assert.equal(emit("tool_call", "bash"), undefined);
  assert.equal(tool, undefined);
  assert.equal(get(), undefined);
});

test("filter active tools and block calls even after reactivation", () => {
  const { active, emit } = setup({ tools: ["read", "inactive"] });
  assert.deepEqual(active, ["read", "caller_ping"]);
  active.push("bash");
  assert.equal(emit("tool_call", "read"), undefined);
  assert.deepEqual(emit("tool_call", "bash"), {
    block: true,
    reason: "Tool not granted: bash",
  });
});

test("submission validates a snapshot and resets on agent_start", async () => {
  const { active, emit, get, tool } = setup({ tools: [] }, result);
  assert.deepEqual(active, ["caller_ping", "rex_submit"]);
  assert.equal(emit("tool_call", "caller_ping"), undefined);
  assert.equal(emit("tool_call", "rex_submit"), undefined);
  assert.ok(tool);
  assert.equal(tool.name, "rex_submit");
  assert.deepEqual(tool.parameters, result.schema);
  const valid = { status: "ok", counts: [1] };
  for (const bad of [
    {},
    { ...valid, counts: [0.5] },
    { ...valid, status: "bad" },
    { ...valid, extra: true },
  ])
    await assert.rejects(tool.execute("id", bad), /schema/);
  await assert.rejects(
    tool.execute("id", {
      ...valid,
      note: "é".repeat(33_000),
    }),
    /64 KiB/,
  );
  assert.equal(get(), undefined);
  assert.ok((await tool.execute("id", valid)).terminate);
  valid.counts.push(2);
  assert.deepEqual(get(), { status: "ok", counts: [1] });
  emit("agent_start");
  assert.equal(get(), undefined);
});
