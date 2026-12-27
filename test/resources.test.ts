import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  executionCommand,
  isEnvironment,
  isResources,
} from "../src/execution.ts";

function context(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "rex scope-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const name of ["systemd-run", "muvm", "bwrap", "env", "nix", "node"])
    symlinkSync(process.execPath, join(directory, name));
  return {
    env: { PATH: directory },
    directory,
    profile: directory,
    cwd: process.cwd(),
    session: join(directory, "session.jsonl"),
    rexSession: "session:test",
  };
}

test("limits use CPU cores and integer memory and task counts", () => {
  assert.ok(isResources({ cpu: 1.5, memoryMiB: 512, swapMiB: 0, tasks: 4 }));
  assert.ok(isResources({ swapMiB: 0 }));
  for (const value of [
    null,
    {},
    { cpuPercent: 50 },
    { cpu: NaN },
    { cpu: Infinity },
    { cpu: 0 },
    { cpu: "1" },
    { memoryMiB: 1.5 },
    { swapMiB: -1 },
    { tasks: 2 ** 31 },
    { tasks: 0 },
  ])
    assert.equal(isResources(value), false);
});

test("flake references cannot inject Nix flags", () => {
  assert.ok(isEnvironment({ flake: ".#checks", locked: true }));
  for (const value of [
    {},
    { flake: " " },
    { flake: "--impure" },
    { flake: "a\0b" },
    { flake: ".", locked: "false" },
    { flake: ".", args: [] },
  ])
    assert.equal(isEnvironment(value), false);
});

const linux = { skip: process.platform !== "linux" };

test("legacy systemd and resource scopes are alternatives", linux, (t) => {
  const ctx = context(t);
  const limits = { memoryMiB: 768, swapMiB: 0, tasks: 128 };
  const resources = { ...limits, cpu: 1.5 };
  const legacy = { backend: "systemd", cpuPercent: 150, ...limits } as const;
  const argv = executionCommand(undefined, { ...ctx, resources }, ["pi"]);
  assert.deepEqual(argv, executionCommand(legacy, ctx, ["pi"]));
  assert.deepEqual(argv.slice(-6), [
    "--property=CPUQuota=150%",
    "--property=MemoryMax=768M",
    "--property=MemorySwapMax=0M",
    "--property=TasksMax=128",
    "--",
    "pi",
  ]);
  assert.throws(
    () => executionCommand(legacy, { ...ctx, resources }, ["pi"]),
    /systemd.*resources/,
  );
});

test("the scope includes the backend and Nix runs inside it", linux, (t) => {
  const ctx = context(t);
  const tool = (name: string) => join(ctx.directory, name);
  const environment = { flake: ".#dev" };
  const resources = { cpu: 0.29 };
  const command = [tool("env"), "TOKEN=1", "/pi", "PATH=arg", "$x y"];
  for (const backend of ["bubblewrap", "microvm"] as const) {
    const argv = executionCommand(
      { backend },
      { ...ctx, resources, environment },
      command,
    );
    const wrapper = tool(backend === "microvm" ? "muvm" : "bwrap");
    assert.equal(argv[0], tool("systemd-run"));
    assert.ok(argv.includes("--property=CPUQuota=29%"));
    assert.ok(argv.indexOf(wrapper) > argv.indexOf("--"));
    assert.ok(argv.indexOf(tool("nix")) > argv.lastIndexOf("--"));
    assert.deepEqual(argv.slice(argv.indexOf(tool("nix"))), [
      tool("nix"),
      "develop",
      "--no-write-lock-file",
      "--no-update-lock-file",
      ".#dev",
      "--command",
      tool("env"),
      "TOKEN=1",
      "/pi",
      "PATH=arg",
      "$x y",
    ]);
  }
});

test("unlocked environments still leave flake.lock alone", (t) => {
  const ctx = context(t);
  const environment = { flake: ".", locked: false };
  const argv = executionCommand(undefined, { ...ctx, environment }, ["pi"]);
  assert.deepEqual(argv, [
    join(ctx.directory, "nix"),
    "develop",
    "--no-write-lock-file",
    ".",
    "--command",
    "pi",
  ]);
});
