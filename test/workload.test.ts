import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type {
  BashOperations,
  ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { installWorkload } from "../src/workload.ts";

interface Tool {
  name: string;
  execute(
    id: string,
    args: unknown,
    signal?: AbortSignal,
  ): Promise<{
    content: { text: string }[];
    isError?: boolean;
  }>;
}

function setup(options: Parameters<typeof installWorkload>[1]) {
  const tools = new Map<string, Tool>();
  const handlers = new Map<string, (event: { toolName: string }) => unknown>();
  let active = [
    "read",
    "bash",
    "caller_ping",
    "write",
    "edit",
    "rex_submit",
    "grep",
    "ls",
    "find",
    "powershell",
    "rex_publish",
    "codemode",
    "tool_search",
  ];
  installWorkload(
    {
      registerTool(tool: Tool) {
        tools.set(tool.name, tool);
      },
      on: handlers.set.bind(handlers),
      getActiveTools: () => active,
      setActiveTools(names: string[]) {
        active = names;
      },
    } as unknown as ExtensionAPI,
    options,
  );
  const emit = (event: string, toolName = "") =>
    handlers.get(event)?.({ toolName });
  emit("session_start");
  function call(name: string, input: unknown, signal?: AbortSignal) {
    const tool = tools.get(name);
    assert.ok(tool);
    return tool.execute("id", input, signal);
  }
  return { active, emit, call };
}

function fixture(t: TestContext) {
  const cwd = process.cwd();
  const env = process.env;
  const profile = mkdtempSync(join(tmpdir(), "workload-"));
  t.after(() => {
    process.env = env;
    process.chdir(cwd);
    rmSync(profile, { recursive: true, force: true });
  });
  const run = join(profile, "run");
  const workspace = join(run, "workspace");
  mkdirSync(workspace, { recursive: true });
  process.chdir(workspace);
  process.env = {
    ...env,
    PI_REXLINGS_RUN_DIR: run,
    PI_CODING_AGENT_DIR: profile,
    PROVIDER_SECRET: "host-only",
  };
  return { profile, run };
}

const linux = { skip: process.platform !== "linux" };

test(
  "workload filters discovery and blocks reactivated tools",
  linux,
  async (t) => {
    const { profile, run } = fixture(t);
    symlinkSync(process.execPath, join(run, "bwrap"));
    process.env.PATH = run;
    const { active, emit } = setup({});
    assert.deepEqual(active, ["read", "bash", "caller_ping", "rex_submit"]);
    for (const name of [
      "ls",
      "find",
      "grep",
      "powershell",
      "codemode",
      "tool_search",
      "write",
      "edit",
      "rex_publish",
      "other",
    ])
      assert.partialDeepStrictEqual(emit("tool_call", name), { block: true });
    assert.equal(emit("tool_call", "read"), undefined);
    process.chdir(profile);
    const invalid = setup({ writable: true });
    await assert.rejects(invalid.call("bash", { command: "true" }), /overlaps/);
    await assert.rejects(invalid.call("read", { path: "test" }), /overlaps/);
  },
);

test("Bubblewrap isolates shell and file operations", linux, async (t) => {
  const { profile } = fixture(t);
  const probe = spawnSync("bwrap", [
    "--unshare-all",
    "--ro-bind",
    "/",
    "/",
    "--",
    "true",
  ]);
  if (probe.status !== 0) return t.skip("Bubblewrap namespaces unavailable");
  const secret = join(profile, "secret");
  writeFileSync(secret, "private");
  symlinkSync(secret, "link");
  const net = readlinkSync("/proc/self/ns/net");
  const { call, emit } = setup({ network: false });
  const result = await call("bash", {
    command:
      'test -z "$PROVIDER_SECRET$PI_CODING_AGENT_DIR" && ' +
      "test ! -e link && readlink /proc/self/ns/net",
  });
  assert.ok(!result.isError);
  assert.match(result.content[0]!.text, /^net:/);
  assert.notEqual(result.content[0]!.text.trim(), net);
  assert.equal((await call("bash", { command: "touch denied" })).isError, true);
  assert.ok(!existsSync("denied"));
  await assert.rejects(call("read", { path: "link" }));
  const { operations } = emit("user_bash") as { operations: BashOperations };
  const { exitCode } = await operations.exec("test ! -e link", profile, {
    onData() {},
  });
  assert.equal(exitCode, 0);
  await assert.rejects(
    call("bash", { command: "sleep 5", timeout: 0.1 }),
    /timed out/,
  );
  await assert.rejects(
    call("bash", { command: "true" }, AbortSignal.abort()),
    /aborted/,
  );

  const writable = setup({ writable: true });
  assert.ok(writable.active.includes("edit"));
  const shared = await writable.call("bash", {
    command: "readlink /proc/self/ns/net",
  });
  assert.equal(shared.content[0]?.text.trim(), net);
  const path = "sub/$(touch injected) 'file'";
  const content = "before\n$(touch injected)\n";
  await writable.call("write", { path, content });
  await writable.call("edit", {
    path,
    edits: [{ oldText: "before", newText: "after" }],
  });
  const read = await writable.call("read", { path });
  assert.equal(read.content[0]?.text, content.replace("before", "after"));
  assert.ok(!existsSync("injected"));
  await assert.rejects(
    writable.call("edit", {
      path: "link",
      edits: [{ oldText: "private", newText: "modified" }],
    }),
  );
  await assert.rejects(
    writable.call("write", { path: "link", content: "overwritten" }),
  );
  assert.equal(readFileSync(secret, "utf8"), "private");
});
