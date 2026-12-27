import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { isExecution } from "../src/execution.ts";
import { parseTask, piCommand, type Task } from "../src/launch.ts";
import { runtimeBundle } from "../src/runtime.ts";

const task: Task = {
  version: 1,
  name: "green-crab",
  model: "fixture/test",
  thinking: "off",
  text: "test",
  rexSession: "session:" + randomUUID(),
  cwd: process.cwd(),
};

test("execution validates backend-specific options on the wire", () => {
  for (const execution of [
    null,
    {},
    "native",
    { backend: "other" },
    { backend: "native", tasks: 1 },
    { backend: "microvm", cpus: 0 },
    { backend: "microvm", cpus: 256 },
    { backend: "microvm", memoryMiB: 511 },
    { backend: "bubblewrap", network: "false" },
    { backend: "bubblewrap", args: ["--bind", "/", "/"] },
    { backend: "systemd", cpuPercent: 0.5 },
    { backend: "systemd", memoryMiB: 0 },
    { backend: "systemd", swapMiB: -1 },
    { backend: "systemd", tasks: 2 ** 31 },
  ]) {
    assert.equal(isExecution(execution), false);
    assert.throws(() => parseTask({ ...task, execution }), /Invalid/);
  }
  for (const execution of [
    { backend: "native" },
    { backend: "microvm", cpus: 1, memoryMiB: 512 },
    { backend: "bubblewrap", network: false, writable: true },
    { backend: "systemd", cpuPercent: 200, swapMiB: 0 },
  ])
    assert.deepEqual(parseTask({ ...task, execution }).execution, execution);
});

test("native preserves wrapper arguments and requires no backend", () => {
  const wrapper = [process.execPath, "$HOME", "two words"];
  const directory = join(task.cwd, "not created");
  const argv = (input: Task) =>
    piCommand(wrapper, process.env, task.cwd, directory, input);
  const native = argv(task);
  assert.deepEqual(argv({ ...task, execution: { backend: "native" } }), native);
  const index = native.indexOf(process.execPath);
  assert.deepEqual(native.slice(index, index + wrapper.length), wrapper);
  assert.equal(native.at(-1), "@" + join(directory, "task.md"));
});

test("the remote bundle includes both execution modules", () => {
  const { payload } = runtimeBundle();
  const sources: string[] = JSON.parse(payload);
  for (const file of ["execution.ts", "vm.ts"]) {
    const url = new URL("../src/" + file, import.meta.url);
    assert.ok(sources.includes(readFileSync(url, "base64")));
  }
});
