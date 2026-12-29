import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  mkdtempSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  symlinkSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as nap } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { executable, object, parseConfig } from "../../src/config.ts";
import { Host, type HostOptions, type Notification } from "../../src/host.ts";
import type { Run, ChildResult } from "../../src/artifacts.ts";
import { claimSession } from "../../src/ownership.ts";
import { Rex } from "../../src/rex.ts";
import { runtimeBundle, runtimeCommand } from "../../src/runtime.ts";

const exec = promisify(execFile);
const cli =
  process.env.PI_REXLINGS_TEST_CLI ??
  fileURLToPath(
    new URL(
      "../../node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
      import.meta.url,
    ),
  );
const pi = [
  process.execPath,
  cli,
  "--offline",
  "--no-approve",
  "--no-skills",
  "--no-context-files",
];
const keeper = [process.execPath, "-e", "setInterval(()=>{},10000)"];
const model = { model: "fixture/test", thinking: "off" as const };

async function until<T>(
  read: () => T | Promise<T>,
  description: string,
): Promise<NonNullable<T>> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await nap(30);
  }
  assert.fail(`Timed out waiting for ${description}`);
}

async function fixture(t: TestContext, parentArgv = keeper, remote = false) {
  const dir = mkdtempSync(join(tmpdir(), "rexlings-"));
  t.diagnostic(`Isolated test artifacts: ${dir}`);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: join(dir, "home"),
    XDG_RUNTIME_DIR: join(dir, "runtime"),
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_STATE_HOME: join(dir, "state"),
    XDG_DATA_HOME: join(dir, "data"),
    PI_CODING_AGENT_DIR: join(dir, "agent"),
    PI_SKIP_VERSION_CHECK: "1",
    SHELL: "/bin/sh",
    LANG: "C.UTF-8",
    TERM: "xterm-256color",
  };
  const cwd = join(dir, "it's a project");
  for (const path of [
    env.HOME!,
    env.XDG_RUNTIME_DIR!,
    env.PI_CODING_AGENT_DIR!,
    cwd,
    join(dir, "bin"),
  ])
    mkdirSync(path, { recursive: true, mode: 0o700 });
  const shell = (v: string) => `'${v.replaceAll("'", "'\\''")}'`;
  writeFileSync(
    join(dir, "bin/pi"),
    `#!/bin/sh\nexport WRAPPER_FIXTURE=from-wrapper\n` +
      `exec ${pi.map(shell).join(" ")} "$@"\n`,
    { mode: 0o700 },
  );
  env.PATH = `${join(dir, "bin")}${delimiter}${env.PATH ?? ""}`;
  const bun = remote ? process.env.PI_REXLINGS_TEST_BUN : undefined;
  if (remote && process.env.PI_REXLINGS_TEST_NIX) {
    for (const bin of ["rex", "env", "bash", "nix", "nix-shell"])
      symlinkSync(executable(bin), join(dir, "bin", bin));
    env.PATH = join(dir, "bin");
    env.NIX_PATH = process.env.NIX_PATH;
  } else if (bun) {
    symlinkSync(bun, join(dir, "bin", "bun"));
    writeFileSync(join(dir, "bin", "node"), "#!/bin/sh\nexit 1\n", {
      mode: 0o700,
    });
  }

  const requests: Record<string, unknown>[] = [];
  let aborted = 0;
  let release: (() => void) | undefined;
  let delegation: unknown = {
    task: "WAIT_FOR_RELEASE",
    name: "fixture-review",
  };
  const provider = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body) as Record<string, unknown>;
    requests.push(payload);
    const transcript = JSON.stringify(payload.messages);
    const parent =
      transcript.includes("PARENT_TEST") &&
      !transcript.includes("delegated child");
    const handoff = transcript.includes("Child report:");
    const followUp =
      Array.isArray(payload.messages) &&
      payload.messages.some((m: unknown) => object(m) && m.role === "tool");
    if (transcript.includes("FAIL_CHILD")) {
      response.writeHead(401, { "Content-Type": "application/json" });
      response.end(
        JSON.stringify({ error: { message: "Fixture denied access" } }),
      );
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const chunk = (delta: unknown, stop: string | null = null) =>
      response.write(
        `data: ${JSON.stringify({
          id: "fixture",
          object: "chat.completion.chunk",
          created: 0,
          model: "test",
          choices: [{ index: 0, delta, finish_reason: stop }],
        })}\n\n`,
      );
    chunk({ role: "assistant", content: "" });
    const calls: { name: string; args: unknown }[] = [];
    if (!followUp && transcript.includes("OVERLAY_TEST"))
      calls.push({
        name: "bash",
        args: { command: "echo OVERLAY_OK >proof && cat proof" },
      });
    if (!followUp && transcript.includes("WORKLOAD_TEST"))
      calls.push({
        name: "bash",
        args: {
          command:
            'test -z "$PI_CODING_AGENT_DIR" && ' +
            "! grep -q eth /proc/net/dev && " +
            'echo "$(cat seed)-isolated" > proof',
        },
      });
    if (!followUp && transcript.includes("STRUCTURED_TEST"))
      calls.push({ name: "rex_submit", args: { count: 42 } });
    if (parent && !handoff && !followUp)
      calls.push({ name: "rex_subagent", args: delegation });
    if (transcript.includes("HELP_CHILD"))
      calls.push({
        name: "caller_ping",
        args: { message: "Need parent input" },
      });
    if (!followUp && transcript.includes("PUBLISH_FILES"))
      calls.push({ name: "rex_publish", args: { paths: ["folder", "data"] } });
    const peer = transcript.match(/ROUTE_TO:([a-z-]+)/)?.[1];
    if (peer && !followUp)
      calls.push(
        { name: "rex_message", args: { to: peer, message: "PEER_ONLY" } },
        { name: "rex_message", args: { to: "parent", message: "PARENT_ONLY" } },
        { name: "rex_record", args: { append: "SHARED_NOTE" } },
      );
    if (calls.length) {
      chunk({
        tool_calls: calls.map(({ name, args }, index) => ({
          index,
          id: "delegate" + index,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        })),
      });
      chunk({}, "tool_calls");
    } else {
      if (transcript.includes("SLOW_CHILD")) {
        chunk({ content: "Working..." });
        response.on("close", () => {
          aborted++;
        });
        return;
      }
      chunk({
        content: parent
          ? handoff
            ? "PARENT_RECEIVED_CHILD_RESULT_42"
            : "Waiting for child."
          : "CHILD_RESULT_42",
      });
      if (!parent && transcript.includes("WAIT_FOR_RELEASE")) {
        release = () => {
          chunk({}, "stop");
          response.end("data: [DONE]\n\n");
        };
        return;
      }
      chunk({}, "stop");
    }
    response.end("data: [DONE]\n\n");
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const address = provider.address();
  assert.ok(address && typeof address !== "string");
  writeFileSync(
    join(env.PI_CODING_AGENT_DIR!, "models.json"),
    JSON.stringify({
      providers: {
        fixture: {
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          apiKey: "test-only",
          api: "openai-completions",
          models: [
            {
              id: "test",
              name: "Fixture",
              reasoning: false,
              input: ["text"],
              contextWindow: 128000,
              maxTokens: 1024,
            },
          ],
        },
      },
    }),
  );

  const extensions = join(env.PI_CODING_AGENT_DIR!, "extensions");
  mkdirSync(extensions);
  if (!remote)
    symlinkSync(
      fileURLToPath(new URL("../../", import.meta.url)),
      join(extensions, "pi-rexlings"),
      "dir",
    );
  writeFileSync(
    join(extensions, "profile-probe.ts"),
    `export default function(pi) {
    pi.on("agent_start",(_e,ctx)=>{
      if (process.env.PI_REXLINGS_RUN_DIR) require("node:fs").writeFileSync(
        process.env.PI_REXLINGS_RUN_DIR + "/profile.json",
        JSON.stringify({marker:process.env.WRAPPER_FIXTURE,cwd:ctx.cwd}));
    });
  }`,
  );
  writeFileSync(
    join(env.PI_CODING_AGENT_DIR!, "mcp.json"),
    JSON.stringify({
      autoEnableCodemode: false,
      mcpServers: {
        profile: {
          command: process.execPath,
          args: [
            fileURLToPath(
              new URL("../fixtures/profile-mcp.mjs", import.meta.url),
            ),
          ],
          exposure: "direct",
        },
      },
    }),
  );

  const endpoint = `unix://${join(env.XDG_RUNTIME_DIR!, "rex/server.sock")}`;
  const server = spawn(
    "rex",
    [
      "server",
      "run",
      "--listen",
      endpoint,
      "--restore=false",
      "--state-dir",
      join(dir, "rex-state"),
    ],
    { env, stdio: ["ignore", "ignore", "pipe"] },
  );
  let serverError = "";
  server.stderr.on("data", (chunk) => {
    serverError = (serverError + String(chunk)).slice(-4000);
  });
  server.on("error", (e) => {
    serverError = String(e);
  });
  const cleanup: (() => Promise<void>)[] = [];
  t.after(async () => {
    try {
      for (const action of cleanup.reverse()) await action();
    } finally {
      if (
        server.pid &&
        server.exitCode === null &&
        server.signalCode === null
      ) {
        const exited = once(server, "close");
        server.kill();
        await exited;
      }
      provider.closeAllConnections();
      provider.close();
      if (serverError) writeFileSync(join(dir, "rex-server.log"), serverError);
    }
  });
  const rex = async (...args: string[]) =>
    (
      await exec(
        "rex",
        ["--autostart=false", "--timeout=2s", "-S", endpoint, ...args],
        { env, timeout: 5000 },
      )
    ).stdout;
  await until(async () => {
    if (!server.pid || server.exitCode !== null)
      assert.fail(`Cannot start isolated Rex: ${serverError}`);
    const identity = await rex("whoami", "--json").then(
      (out) => JSON.parse(out),
      () => null,
    );
    return identity?.endpoint === endpoint;
  }, "isolated Rex socket");
  const created = JSON.parse(
    await rex(
      "new",
      "host-session",
      "--shell=none",
      "-c",
      cwd,
      "--json",
      "--",
      ...parentArgv,
    ),
  );
  const session: string = created.session_id;
  const parent: string = created.initial_windows[0].block_ids[0];
  const parentWindow: string = created.initial_windows[0].window_id;
  const inspect = async () =>
    JSON.parse(await rex("session", "inspect", session, "--json")) as {
      active_window_id: string;
      windows: { window_id: string; label: string }[];
    };
  const blocks = async () =>
    JSON.parse(
      await rex("api", "call", "-s", session, "session.list_blocks", "{}"),
    ).blocks as { block_id: string; window_id?: string }[];
  const results: { run: Run; result: ChildResult }[] = [];
  const options: HostOptions = {
    session: "fixture",
    rexSession: session,
    parent,
    config: parseConfig({}),
    env,
    onResult: (run) => {
      results.push({ run, result: run.result });
    },
  };
  async function host(preserve = false) {
    const value = new Host(options);
    cleanup.push(() => value.shutdown(preserve));
    await value.start();
    return value;
  }
  return {
    dir,
    endpoint,
    cwd,
    env,
    host,
    options,
    rex,
    inspect,
    blocks,
    session,
    parent,
    parentWindow,
    requests,
    results,
    aborted: () => aborted,
    release: () => release,
    delegate(args: unknown) {
      delegation = args;
    },
  };
}

for (const execution of [
  { backend: "bubblewrap" },
  { backend: "microvm", cpus: 2, memoryMiB: 1024 },
  {
    backend: "systemd",
    cpuPercent: 75,
    memoryMiB: 1024,
    swapMiB: 0,
    tasks: 128,
  },
] as const) {
  test(
    "execution: " + execution.backend,
    {
      skip: !process.env.PI_REXLINGS_TEST_BACKENDS,
      timeout: 35_000,
    },
    async (t) => {
      const f = await fixture(t);
      if (execution.backend === "systemd") {
        symlinkSync(
          join(process.env.XDG_RUNTIME_DIR!, "systemd"),
          join(f.env.XDG_RUNTIME_DIR!, "systemd"),
        );
      }
      const extensions = join(f.env.PI_CODING_AGENT_DIR!, "extensions");
      writeFileSync(
        join(extensions, "probe.ts"),
        `import fs from "node:fs";
      import os from "node:os";
      export default function(pi) {
        pi.on("session_start", (_event, ctx) => {
          const dir = process.env.PI_REXLINGS_RUN_DIR;
          const read = path => fs.readFileSync(path, "utf8").trim();
          const {backend} = JSON.parse(read(dir + "/task.json")).execution;
          let result;
          if (backend === "systemd") {
            const group = read("/proc/self/cgroup").split("0::")[1];
            const files = ["cpu.max", "memory.max", "memory.swap.max",
              "pids.max"];
            result = files.map(f => read("/sys/fs/cgroup" + group + "/" + f));
          } else if (backend === "bubblewrap") {
            try { fs.writeFileSync("probe", ""); }
            catch (e) { result = e.code; }
          } else {
            result = [read("/proc/sys/kernel/random/boot_id"),
              os.cpus().length, os.totalmem()];
          }
          fs.writeFileSync(dir + "/probe.json", JSON.stringify({
            cwd: process.cwd(), result, id: ctx.sessionManager.getSessionId(),
          }));
        });
      }`,
      );
      const host = await f.host();
      const run = await host.launch({
        ...model,
        cwd: f.cwd,
        execution,
        persistent: true,
      });
      const dir = join(host.root, run.id);
      try {
        await until(
          () => existsSync(join(dir, "ready.json")) || f.results[0],
          "child ready",
        );
        assert.equal(f.results.length, 0);
        await host.permissions(run.id, ["parent"]);
        await until(() => existsSync(join(dir, "cursor.json")), "guest inbox");
        assert.deepEqual(run.execution, execution);
        const { cwd, result, id } = JSON.parse(
          readFileSync(join(dir, "probe.json"), "utf8"),
        );
        assert.equal(cwd, f.cwd);
        const claim = () => claimSession(f.env.PI_CODING_AGENT_DIR!, id);
        assert.throws(claim, /already in use/);
        switch (execution.backend) {
          case "bubblewrap":
            assert.equal(result, "EROFS");
            break;
          case "microvm":
            assert.notEqual(
              result[0],
              readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
            );
            assert.equal(result[1], 2);
            assert.ok(result[2] > 512 * 2 ** 20 && result[2] <= 1024 * 2 ** 20);
            break;
          case "systemd":
            assert.deepEqual(result, [
              "75000 100000",
              "1073741824",
              "0",
              "128",
            ]);
        }
        assert.equal((await host.cancel(run.id)).confirmed, true);
        await until(() => {
          try {
            claim()();
            return true;
          } catch {
            return false;
          }
        }, "released Pi session");
      } catch (error) {
        t.diagnostic(
          await f
            .rex("capture", "-s", f.session, "-b", run.terminal!, "--trim")
            .catch(String),
        );
        throw error;
      }
    },
  );
}

test(
  "Pi delegates in a background Rex tab and receives one follow-up",
  { timeout: 30_000 },
  async (t) => {
    const f = await fixture(t, [
      ...pi,
      "--provider",
      "fixture",
      "--model",
      "test",
      "--thinking",
      "off",
      "--",
      "PARENT_TEST: Delegate to a Rex subagent",
    ]);
    await until(f.release, "real child model request");
    const before = await f.inspect();
    assert.equal(before.active_window_id, f.parentWindow);
    assert.equal(before.windows.length, 2);
    const childWindow = before.windows.find(
      (w) => w.window_id !== f.parentWindow,
    )!;
    assert.match(childWindow.label, /^[a-z]+-[a-z]+$/);
    const child = (await f.blocks()).find(
      (b) => b.window_id === childWindow.window_id,
    )!;
    const screen = await f.rex(
      "capture",
      "-s",
      f.session,
      "-b",
      f.parent,
      "--trim",
    );
    assert.match(screen, /1 active/);
    assert.match(screen, /fixture-review/);
    const childRequest = f.requests.find((request) =>
      JSON.stringify(request.messages).includes("delegated child"),
    );
    assert.ok(childRequest);
    const toolNames = (
      childRequest.tools as { function: { name: string } }[]
    ).map((tool) => tool.function.name);
    assert.ok(
      toolNames.includes("caller_ping") &&
        toolNames.includes("mcp__profile__echo"),
    );
    const parentTools = (
      f.requests[0]!.tools as { function: { name: string } }[]
    ).map((tool) => tool.function.name);
    assert.deepEqual(
      parentTools
        .filter((name) =>
          /^(?:rex_)?(?:subagent|hosts_list|sessions_list|session_create)/.test(
            name,
          ),
        )
        .sort(),
      [
        "rex_hosts_list",
        "rex_session_create",
        "rex_sessions_list",
        "rex_subagent",
        "rex_subagent_cancel",
        "rex_subagent_forget",
        "rex_subagent_interrupt",
        "rex_subagent_resume",
        "rex_subagents_list",
      ],
    );
    assert.deepEqual(
      toolNames.filter((name) => name.startsWith("rex_")).sort(),
      ["rex_message", "rex_publish"],
    );
    f.release()!();
    const view = await until(async () => {
      const text = await f.rex(
        "capture",
        "-s",
        f.session,
        "-b",
        f.parent,
        "--trim",
      );
      return text.includes("PARENT_RECEIVED_CHILD_RESULT_42")
        ? text
        : undefined;
    }, "automatic parent follow-up");
    assert.match(view, /Completed/);
    assert.deepEqual(
      (await f.inspect()).windows.map((w) => w.window_id),
      [f.parentWindow],
    );
    const reports = f.requests.filter((r) =>
      JSON.stringify(r.messages).includes("Child report:"),
    );
    assert.equal(reports.length, 1);
    const messages = JSON.stringify(reports[0]!.messages);
    assert.match(messages, /CHILD_RESULT_42/);
    assert.ok(messages.includes(childWindow.window_id));
    assert.ok(!(await f.blocks()).some((b) => b.block_id === child.block_id));
  },
);

test(
  "session selection survives rename and isolates cancellation",
  { timeout: 30_000 },
  async (t) => {
    const f = await fixture(t);
    const host = await f.host(true);
    const target = await host.createSession("Separate work");
    const layout = async () =>
      JSON.parse(await f.rex("session", "inspect", target.id, "--json"));
    assert.equal((await layout()).windows?.length ?? 0, 0);
    assert.deepEqual(await host.sessions(), [
      { id: f.session, name: "host-session", current: true },
      { ...target, current: false },
    ]);
    const input = { ...model, task: "SLOW_CHILD", cwd: f.cwd };
    const parentLayout = async () => {
      const { active_window_id, windows } = await f.inspect();
      return { active_window_id, windows };
    };
    const before = await parentLayout();
    await assert.rejects(
      host.launch({ ...input, session: "separate work" }),
      /Unknown Rex session/,
    );
    assert.equal(host.runs.size, 0);

    const child = await host.launch({ ...input, session: target.name });
    assert.ok(child.terminal);
    assert.equal(child.rexSession, target.id);
    await until(
      () => host.runs.get(child.id)?.status === "working",
      "status in destination session",
    );
    assert.deepEqual(await parentLayout(), before);
    assert.equal((await layout()).windows[0].window_id, child.window);

    await host.createSession(target.name);
    await assert.rejects(
      host.launch({ ...input, session: target.name }),
      /Ambiguous Rex session/,
    );
    await f.rex(
      "api",
      "call",
      "session.set_label",
      JSON.stringify({ session_id: target.id, label: "Renamed" }),
    );
    await host.shutdown(true);
    const recovered = await f.host();
    assert.equal(recovered.runs.get(child.id)?.rexSession, target.id);
    await recovered.interrupt(child.id);
    await until(() => f.aborted() > 0, "interruption in destination session");
    assert.equal((await recovered.cancel(child.id)).confirmed, true);
    const cancellation = await until(
      () => f.results.find(({ run }) => run.id === child.id),
      "cross-session cancellation report",
    );
    assert.equal(cancellation.result.outcome, "cancelled");
    assert.equal((await layout()).windows?.length ?? 0, 0);

    const done = await recovered.launch({
      ...model,
      task: "Return CHILD_RESULT_42",
      cwd: f.cwd,
      session: target.id,
    });
    const completion = await until(
      () => f.results.find(({ run }) => run.id === done.id),
      "cross-session completion report",
    );
    assert.equal(completion.result.outcome, "completed");
    assert.equal(completion.result.text, "CHILD_RESULT_42");
    assert.equal(completion.run.rexSession, target.id);

    const removed = await recovered.launch({ ...input, session: target.id });
    await until(
      () => recovered.runs.get(removed.id)?.status === "working",
      "child in session to be removed",
    );
    await f.rex("kill", target.id);
    const ended = await until(
      () => f.results.find(({ run }) => run.id === removed.id),
      "report after destination session removal",
    );
    assert.notEqual(ended.result.outcome, "completed");
    assert.deepEqual(await parentLayout(), before);
  },
);

test(
  "offline workload keeps Pi online and publishes a snapshot diff",
  {
    skip: !process.env.PI_REXLINGS_TEST_BACKENDS,
    timeout: 30000,
  },
  async (t) => {
    const f = await fixture(t);
    await exec("git", ["init", "-q"], { cwd: f.cwd });
    writeFileSync(join(f.cwd, "seed"), "start");
    symlinkSync(
      join(process.env.XDG_RUNTIME_DIR!, "systemd"),
      join(f.env.XDG_RUNTIME_DIR!, "systemd"),
    );
    const host = await f.host();
    const run = await host.launch({
      ...model,
      cwd: f.cwd,
      task: "WORKLOAD_TEST",
      execution: {
        backend: "bubblewrap",
        scope: "workload",
        network: false,
        writable: true,
      },
      resources: { cpu: 1.5, memoryMiB: 1024 },
      workspace: { mode: "snapshot" },
    });
    const { result } = await until(() => f.results[0], "workload report");
    assert.equal(result.outcome, "completed", result.text);
    assert.equal(existsSync(join(f.cwd, "proof")), false);
    assert.match(
      String(await host.inspect(run.id, "changes")),
      /\+start-isolated/,
    );
    const saved = await host.checkpoint(run.id, true);
    const fork = await host.restore(saved.id, "RESTORED_WORKLOAD");
    assert.equal(
      readFileSync(join(fork.cwd, "proof"), "utf8"),
      "start-isolated\n",
    );
    await until(() => host.runs.get(fork.id)?.activity === "idle", "restored");
    const stopped = await host.checkpoint(fork.id, true, true);
    assert.ok("suspended" in stopped && stopped.suspended);
  },
);

test(
  "duration budget ends an unresponsive request",
  {
    timeout: 30000,
  },
  async (t) => {
    const f = await fixture(t);
    const host = await f.host();
    await host.launch({
      ...model,
      cwd: f.cwd,
      task: "SLOW_CHILD",
      budget: { durationSeconds: 2 },
    });
    const { result } = await until(() => f.results[0], "budget report");
    assert.equal(result.outcome, "failed");
    assert.match(result.text, /durationSeconds/);
  },
);

test(
  "lost agents retire quietly and resume from private history",
  {
    timeout: 30000,
  },
  async (t) => {
    const f = await fixture(t);
    const first = await f.host(true);
    const agent = await first.launch({
      ...model,
      cwd: f.cwd,
      task: "OLD_CONTEXT",
      persistent: true,
      sendTo: ["parent"],
      sharedRecord: true,
    });
    await until(() => first.runs.get(agent.id)?.activity === "idle", "idle");
    const saved = first.runs.get(agent.id)!;
    const history = readFileSync(saved.sessionFile!);
    await first.shutdown(true);

    // Model legacy manifests after a reboot. Even if a block ID still
    // resolves, a stale cancellation must never close that block.
    for (let i = 0; i < 9; i++) {
      const id = i ? randomUUID() : agent.id;
      const directory = join(first.root, id);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(directory, i === 1 ? "run.retired.json" : "run.json"),
        JSON.stringify({
          ...saved,
          id,
          name: "stale-" + i,
          instance: "old-instance",
          localHostId: undefined,
          activity: undefined,
          cancelled: i !== 8,
          problem: "Cancellation unconfirmed",
        }),
      );
    }
    const recovered = await f.host(true);
    assert.equal(recovered.list().length, 9);
    for (const run of recovered.list()) {
      assert.equal(run.result?.outcome, "lost");
      assert.equal(run.problem, null);
      assert.ok(run.delivered);
    }
    assert.deepEqual(f.results, []);
    assert.equal(recovered.active, false);
    assert.ok((await f.blocks()).some((b) => b.block_id === agent.terminal));

    const replacement = await recovered.resume("stale-0");
    assert.notEqual(replacement.sessionFile, saved.sessionFile);
    assert.deepEqual(replacement.sendTo, []);
    assert.equal(replacement.sharedRecord, false);
    await until(
      () => recovered.runs.get(replacement.id)?.activity === "idle",
      "replacement",
    );

    await recovered.assign(replacement.id, "NEW_TASK");
    await until(() => f.requests.length === 2, "replacement task");
    assert.match(JSON.stringify(f.requests[1]!.messages), /OLD_CONTEXT/);
    assert.deepEqual(readFileSync(saved.sessionFile!), history);

    await recovered.forget(replacement.id);
    await recovered.forget("stale-1");
    await recovered.shutdown(true);

    const again = await f.host();
    assert.equal(again.list().length, 8);
    assert.ok(again.list().every((r) => r.result?.outcome === "lost"));
    assert.ok(
      (await f.blocks()).some((b) => b.block_id === replacement.terminal),
    );
    assert.ok(existsSync(replacement.sessionFile!));
    assert.deepEqual(f.results, []);
  },
);

test(
  "disconnected agents retry without adopting another host",
  {
    timeout: 30000,
  },
  async (t) => {
    const f = await fixture(t);
    const remote = await fixture(t, keeper, true);
    const first = await f.host(true);
    const run = await first.launch({ ...model, cwd: f.cwd, persistent: true });
    await first.shutdown(true);

    const path = join(first.root, run.id, "run.json");
    const identity = JSON.parse(await remote.rex("whoami", "--json"));
    const offline = {
      ...run,
      remoteHost: "fixture",
      remoteHostId: identity.host_id,
      localHostId: undefined,
      rexSession: remote.session,
      instance: randomUUID(),
      terminal: remote.parent,
      cancelled: true,
    };
    writeFileSync(path, JSON.stringify(offline));

    const host = await f.host(true);
    assert.equal(host.runs.get(run.id)?.disconnected, true);
    assert.equal(host.runs.get(run.id)?.result, null);

    await f.rex("hosts", "add", "fixture", remote.endpoint);
    await until(
      () => host.runs.get(run.id)?.result?.outcome === "lost",
      "retry",
    );
    assert.ok(
      (await remote.blocks()).some((b) => b.block_id === remote.parent),
    );
    await host.shutdown(true);

    writeFileSync(
      path,
      JSON.stringify({ ...offline, remoteHostId: randomUUID() }),
    );
    const changed = await f.host(true);
    assert.equal(changed.runs.get(run.id)?.disconnected, true);
    assert.equal(
      changed.runs.get(run.id)?.problem,
      "Rex host identity changed",
    );
    assert.equal(changed.runs.get(run.id)?.result, null);
    assert.deepEqual(f.results, []);
  },
);

test(
  "queued tasks survive reload and idle closure preserves results",
  {
    timeout: 50000,
  },
  async (t) => {
    const f = await fixture(t);
    const first = await f.host(true);
    const agent = await first.launch({
      ...model,
      cwd: f.cwd,
      persistent: true,
      task: "WAIT_FOR_RELEASE",
    });
    const release = await until(f.release, "first request");
    const low = await first.assign(agent.id, "LOW_PRIORITY", 1);
    const high = await first.assign(agent.id, "HIGH_PRIORITY", 3);
    first.group("audit", [agent.id, agent.name]);
    await first.shutdown(true);
    const host = await f.host();
    assert.deepEqual(host.group("audit").members, [agent.id]);
    release();
    await until(() => f.requests.length === 2, "priority assignment");
    assert.match(JSON.stringify(f.requests[1]!.messages), /HIGH_PRIORITY/);
    assert.doesNotMatch(
      JSON.stringify(f.requests[1]!.messages),
      /LOW_PRIORITY/,
    );
    f.release()!();
    await until(() => f.requests.length === 3, "queued task");
    assert.equal(host.task(agent.id, high.id).phase, "completed");
    f.release()!();
    await until(
      () => host.task(agent.id, low.id).phase === "completed",
      "report",
    );
    const usage = await host.inspect(agent.id, "usage");
    assert.ok(usage);
    const saved = await host.checkpoint(agent.id);
    const fork = await host.restore(saved.id);
    assert.notEqual(fork.sessionFile, agent.sessionFile);
    const rex = new Rex(f.env);
    await rex.identity();
    await rex.close(f.session, agent.terminal!);
    await until(() => host.runs.get(agent.id)?.phase === "finished", "closure");
    assert.equal(host.runs.get(agent.id)?.result?.outcome, "completed");
    assert.equal(f.results.length, 0);
    assert.equal(host.task(agent.id, low.id).phase, "completed");
    await host.cancel(fork.id);
  },
);

test(
  "structured result wakes subscriber without a peer grant",
  {
    timeout: 30000,
  },
  async (t) => {
    const f = await fixture(t);
    const host = await f.host();
    const target = await host.launch({
      ...model,
      cwd: f.cwd,
      persistent: true,
    });
    const source = await host.launch({
      ...model,
      cwd: f.cwd,
      task: "STRUCTURED_TEST",
      resultSpec: {
        schema: {
          type: "object",
          properties: { count: { type: "integer" } },
          required: ["count"],
          additionalProperties: false,
        },
      },
      policy: { tools: [], publish: false },
    });
    host.subscribe(target.id, source.id, ["completed"]);
    const { result } = await until(() => f.results[0], "structured result");
    assert.equal(result.outcome, "completed", result.text);
    assert.deepEqual(result.data, { count: 42 });
    await until(
      () =>
        f.requests.some((r) =>
          JSON.stringify(r.messages).includes("Subscribed event"),
        ),
      "event wake",
    );
    await host.cancel(target.id);
  },
);

test(
  "persistent agent reports across parent exits and changes of block",
  { timeout: 40000 },
  async (t) => {
    const f = await fixture(t);
    const events: Notification[] = [];
    const options = {
      ...f.options,
      onEvent: (_run: Run, event: Notification) => {
        events.push(event);
      },
    };
    const first = new Host(options);
    t.after(() => first.shutdown(true));
    await first.start();
    await assert.rejects(new Host(options).start(), /already in use/);
    const agent = await first.launch({
      ...model,
      cwd: f.cwd,
      task: "WAIT_FOR_RELEASE",
      persistent: true,
    });
    const release = await until(f.release, "first Pi request");
    await first.shutdown(false);
    release();

    const tab = JSON.parse(
      await f.rex("new", "resume", "--shell=none", "--json", "--", ...keeper),
    );
    const resumed = new Host({
      ...options,
      rexSession: tab.session_id,
      parent: tab.initial_windows[0].block_ids[0],
    });
    t.after(() => resumed.shutdown(true));
    await resumed.start();
    const report = await until(() => events[0], "offline report");
    assert.equal(report.kind, "report");
    await resumed.acknowledge(report.id);
    assert.equal(resumed.runs.get(agent.id)?.terminal, agent.terminal);
    await assert.rejects(
      resumed.launch({
        ...model,
        cwd: f.cwd,
        task: "busy",
        piSession: { mode: "resume", source: agent.sessionFile! },
      }),
      /live/,
    );
    await resumed.message(agent.id, "SECOND_ASSIGNMENT");
    await until(() => f.requests.length === 2, "follow-up");
    assert.match(JSON.stringify(f.requests[1]!.messages), /SECOND_ASSIGNMENT/);
    f.release()!();
    const next = await until(() => events[1], "next report");
    assert.notEqual(next.id, report.id);
    assert.equal(next.kind, "report");
    assert.equal((await resumed.cancel(agent.id)).confirmed, true);
    await assert.rejects(resumed.message(agent.id, "no"), /not available/);
  },
);

test(
  "directed grants, idle peers and the shared record",
  {
    timeout: 40_000,
  },
  async (t) => {
    const f = await fixture(t);
    const events: Notification[] = [];
    const host = new Host({
      ...f.options,
      onEvent(_run, event) {
        events.push(event);
      },
    });
    t.after(() => host.shutdown(true));
    await host.start();
    const config = {
      ...model,
      cwd: f.cwd,
      persistent: true,
      sharedRecord: true,
    };
    const peer = await host.launch(config);
    const writer = await host.launch({
      ...config,
      task: "ROUTE_TO:" + peer.name,
      sendTo: [peer.id, "parent"],
    });
    await until(
      () => events.some((e) => e.kind === "message"),
      "parent message",
    );
    const message = events.find((e) => e.kind === "message");
    assert.equal(message?.text, "PARENT_ONLY");
    const peerRequest = await until(
      () =>
        f.requests.find((r) =>
          JSON.stringify(r.messages).includes(
            "Agent message from " + writer.name,
          ),
        ),
      "peer delivery",
    );
    assert.match(JSON.stringify(peerRequest.messages), /PEER_ONLY/);
    assert.doesNotMatch(JSON.stringify(peerRequest.messages), /PARENT_ONLY/);
    assert.deepEqual(host.runs.get(peer.id)?.sendTo, []);
    const record = join(host.root, peer.id, "record.json");
    await until(() => existsSync(record), "shared note");
    const notes = JSON.parse(readFileSync(record, "utf8"));
    assert.equal(notes[0].author, writer.name);
    assert.equal(notes[0].text, "SHARED_NOTE");
    assert.deepEqual(await host.permissions(writer.id, []), []);
    await assert.rejects(host.permissions(writer.id, [writer.name]), /self/);
    await host.cancel(peer.id);
    await host.cancel(writer.id);
  },
);

test(
  "explicit restore transfers a private history clone between servers",
  {
    timeout: 30000,
  },
  async (t) => {
    const parent = await fixture(t);
    const remote = await fixture(t, keeper, true);
    await parent.rex("hosts", "add", "fixture", remote.endpoint);
    const host = await parent.host();
    const info = await host.capabilities("fixture", remote.session);
    assert.ok(info.installed.includes("node"));
    const run = await host.launch({
      ...model,
      cwd: parent.cwd,
      task: "LOCAL_SEED",
    });
    await until(() => parent.results[0], "original report");
    const saved = await host.checkpoint(run.id);
    const branch = await host.restore(saved.id, "REMOTE_BRANCH", {
      host: "fixture",
      session: remote.session,
      cwd: remote.cwd,
    });
    assert.equal(branch.problem, null);
    const request = await until(() => remote.requests[0], "remote branch");
    const messages = JSON.stringify(request.messages);
    assert.match(messages, /LOCAL_SEED/);
    assert.match(messages, /REMOTE_BRANCH/);
    await host.cancel(branch.id);
  },
);

test(
  "overlay writes are visible only inside the child",
  {
    skip: !process.env.PI_REXLINGS_TEST_BACKENDS,
    timeout: 30000,
  },
  async (t) => {
    const f = await fixture(t);
    const host = await f.host();
    await host.launch({
      ...model,
      cwd: f.cwd,
      task: "OVERLAY_TEST",
      workspace: { mode: "overlay" },
    });
    const { result } = await until(() => f.results[0], "overlay report");
    assert.equal(result.outcome, "completed", result.text);
    assert.match(JSON.stringify(f.requests[1]!.messages), /OVERLAY_OK/);
    assert.equal(existsSync(join(f.cwd, "proof")), false);
  },
);

test(
  "remote persistent agent publishes a file and directory",
  {
    timeout: 40_000,
  },
  async (t) => {
    const parent = await fixture(t);
    const remote = await fixture(t, keeper, true);
    await parent.rex("hosts", "add", "fixture", remote.endpoint);
    const events: Notification[] = [];
    const host = new Host({
      ...parent.options,
      onEvent(_run, event) {
        events.push(event);
      },
    });
    t.after(() => host.shutdown(true));
    await host.start();
    await exec("git", ["init", "-q"], { cwd: remote.cwd });
    mkdirSync(join(remote.cwd, "folder"));
    writeFileSync(join(remote.cwd, "folder", "empty"), "");
    writeFileSync(join(remote.cwd, "data"), Buffer.from([0, 255, 42]));
    const run = await host.launch({
      ...model,
      task: "PUBLISH_FILES",
      workspace: { mode: "snapshot" },
      ...(process.env.PI_REXLINGS_TEST_BACKENDS && {
        execution: { backend: "bubblewrap" as const },
      }),
      persistent: true,
      host: "fixture",
      session: remote.session,
      cwd: remote.cwd,
    });
    const event = await until(
      () => events.at(0) ?? parent.results[0]?.result,
      "remote report",
    );
    if (!("kind" in event)) {
      const rex = new Rex(remote.env);
      await rex.identity();
      assert.fail(
        event.text + (await rex.capture(remote.session, run.terminal!)),
      );
    }
    assert.equal(event.kind, "report");
    const batch = event.result.outputs?.[0];
    assert.ok(batch);
    const path = join(host.root, run.id, "outputs", batch);
    assert.deepEqual(
      readFileSync(join(path, "data")),
      Buffer.from([0, 255, 42]),
    );
    assert.equal(readFileSync(join(path, "folder", "empty")).length, 0);
    assert.ok(await host.inspect(run.id, "usage"));
    assert.equal(await host.inspect(run.id, "changes"), "");
    await host.message(run.id, "CHECK_REMOTE_MAIL");
    await until(() => events.at(1), "remote follow-up");
    assert.match(JSON.stringify(remote.requests.at(-1)), /CHECK_REMOTE_MAIL/);
    assert.equal((await host.cancel(run.id)).confirmed, true);
  },
);

test(
  "remote Rex report survives parent reload",
  { timeout: 45_000 },
  async (t) => {
    const parent = await fixture(t);
    const destination = await fixture(t, keeper, true);
    const hostId = JSON.parse(
      await destination.rex("whoami", "--json"),
    ).host_id;
    await parent.rex("hosts", "add", "fixture", destination.endpoint);
    await parent.rex("hosts", "add", "loopback", parent.endpoint);
    const options = {
      ...parent.options,
      config: parseConfig({
        piCommand: ["/nonexistent/parent-pi"],
      }),
    };
    const before = (await parent.inspect()).windows;
    const host = new Host(options);
    t.after(() => host.shutdown(true));
    await host.start();
    assert.ok((await host.hosts()).includes("fixture"));
    await assert.rejects(host.sessions("unconfigured"), /not registered/);
    await assert.rejects(
      host.createSession("No local fallback", "loopback"),
      /resolved to the parent host/,
    );
    const target = await host.createSession("Remote work", "fixture");
    assert.ok(
      (await host.sessions("fixture")).some(
        (s) => s.id === target.id && !s.current,
      ),
    );
    const input = {
      ...model,
      session: target.id,
      cwd: destination.cwd,
      task: "WAIT_FOR_RELEASE\n" + "literal '$(text)' 🦊\n".repeat(4500),
    };
    await assert.rejects(
      host.launch({
        ...model,
        cwd: destination.cwd,
        task: input.task,
        host: "fixture",
      }),
      /explicit session/,
    );
    assert.equal(host.runs.size, 0);

    const rex = new Rex(destination.env);
    await rex.identity();
    const { digest, payload } = runtimeBundle();
    const { terminal } = await rex.launch(
      destination.session,
      "wrong destination",
      undefined,
      [
        executable("env", destination.env),
        `REX_SESSION=${parent.session}`,
        ...runtimeCommand(
          digest,
          "launch",
          randomUUID(),
          parent.session,
          payload,
        ),
      ],
      true,
    );
    try {
      assert.equal(
        await until(async () => {
          const status = await rex.exited(destination.session, terminal);
          return status === null ? undefined : { status };
        }, "mismatched runtime exit").then(({ status }) => status),
        1,
      );
      assert.match(
        await rex.capture(destination.session, terminal),
        /Runtime destination does not match this Rex terminal/,
      );
    } finally {
      await rex.close(destination.session, terminal);
    }
    assert.equal(
      existsSync(join(destination.env.PI_CODING_AGENT_DIR!, "rexlings")),
      false,
    );

    const run = await host.launch({ ...input, host: "fixture" });
    assert.equal(run.remoteHost, "fixture");
    assert.equal(run.remoteHostId, hostId);
    assert.equal(run.rexSession, target.id);
    assert.ok(run.terminal);
    assert.equal(run.phase, "running", run.problem ?? "");
    const release = await until(
      destination.release,
      "remote Pi provider request",
    );
    assert.equal(parent.requests.length, 0);
    assert.deepEqual((await parent.inspect()).windows, before);
    const remoteDir = join(
      destination.env.PI_CODING_AGENT_DIR!,
      "rexlings",
      "incoming",
      run.id,
    );
    assert.deepEqual(
      JSON.parse(readFileSync(join(remoteDir, "profile.json"), "utf8")),
      {
        marker: "from-wrapper",
        cwd: destination.cwd,
      },
    );
    assert.deepEqual(
      readFileSync(join(remoteDir, "task.md")),
      readFileSync(join(host.root, run.id, "task.md")),
    );
    const installed = join(
      destination.env.PI_CODING_AGENT_DIR!,
      "rexlings",
      "runtime",
      run.runtime!,
      "launch.ts",
    );
    assert.deepEqual(
      readFileSync(installed),
      readFileSync(new URL("../../src/launch.ts", import.meta.url)),
    );
    await host.shutdown(true);
    release();
    await until(
      () => existsSync(join(remoteDir, "result.json")),
      "report stored remotely without a relay",
    );
    await until(async () => {
      const blocks =
        JSON.parse(
          await destination.rex(
            "api",
            "call",
            "session.list_blocks",
            JSON.stringify({ session_id: target.id }),
          ),
        ).blocks ?? [];
      return !blocks.some(
        (block: { block_id: string }) => block.block_id === run.terminal,
      );
    }, "remote Pi exit");

    const recovered = new Host(options);
    t.after(() => recovered.shutdown(false));
    await recovered.start();
    const result = await until(
      () => parent.results.find(({ run: report }) => report.id === run.id),
      "recovered remote report",
    );
    assert.equal(result.result.text, "CHILD_RESULT_42");
    assert.equal(result.result.outcome, "completed");
    assert.deepEqual(
      result.result,
      JSON.parse(readFileSync(join(remoteDir, "result.json"), "utf8")),
    );
    assert.deepEqual(
      result.result,
      JSON.parse(
        readFileSync(join(recovered.root, run.id, "result.json"), "utf8"),
      ),
    );
    await recovered.acknowledge(run.id);

    const next = await recovered.launch({
      ...input,
      host: "fixture",
      task: "SLOW_CHILD",
    });
    await until(
      () => destination.requests.length === 2,
      "second remote Pi provider request",
    );
    await recovered.interrupt(next.id);
    await until(() => destination.aborted() === 1, "remote interrupt");
    assert.equal((await recovered.cancel(next.id)).confirmed, true);
    await until(
      () => parent.results.some(({ run }) => run.id === next.id),
      "remote cancellation report",
    );
    assert.equal(
      parent.results.filter(({ run: report }) => report.id === run.id).length,
      1,
    );
    assert.deepEqual((await parent.inspect()).windows, before);
    await until(async () => {
      const blocks =
        JSON.parse(
          await destination.rex(
            "api",
            "call",
            "session.list_blocks",
            JSON.stringify({ session_id: target.id }),
          ),
        ).blocks ?? [];
      return blocks.length === 0;
    }, "finished child and read helper blocks to close");

    parent.delegate({
      ...input,
      host: "fixture",
      task: "Return the fixture answer",
    });
    const tui = JSON.parse(
      await parent.rex(
        "new",
        "parent-pi",
        "--shell=none",
        "-c",
        parent.cwd,
        "--json",
        "--",
        ...pi,
        "--provider",
        "fixture",
        "--model",
        "test",
        "--thinking",
        "off",
        "--",
        "PARENT_TEST: Delegate to the remote host",
      ),
    );
    const tuiBlock = tui.initial_windows[0].block_ids[0];
    await until(async () => {
      const screen = await parent.rex(
        "capture",
        "-s",
        tui.session_id,
        "-b",
        tuiBlock,
        "--trim",
      );
      return screen.includes("PARENT_RECEIVED_CHILD_RESULT_42");
    }, "real parent Pi receiving its remote child's report");
    assert.equal(
      parent.requests.filter(({ messages }) =>
        JSON.stringify(messages).includes("Rex host: fixture"),
      ).length,
      1,
    );
  },
);

test(
  "Pi retains wrapper and profile across completion, help and failure",
  { timeout: 30_000 },
  async (t) => {
    const f = await fixture(t);
    const other = JSON.parse(
      await f.rex("new", "other-session", "--json", "--", ...keeper),
    );
    const inspectOther = async () =>
      JSON.parse(await f.rex("session", "inspect", other.session_id, "--json"));
    const beforeOther = (await inspectOther()).windows;
    const host = await f.host();
    for (const [task, outcome, text] of [
      [
        "A literal task: 'quoted' $(not-a-shell)\nsecond line",
        "completed",
        /CHILD_RESULT_42/,
      ],
      ["HELP_CHILD", "help", /Need parent input/],
      ["FAIL_CHILD", "failed", /Fixture denied access/],
    ] as const) {
      const run = await host.launch({ ...model, task, cwd: f.cwd });
      const result = (
        await until(
          () => f.results.find((r) => r.run.id === run.id),
          `${outcome} result`,
        )
      ).result;
      if (result.outcome !== outcome && run.terminal) {
        t.diagnostic(
          await f.rex("capture", "-s", f.session, "-b", run.terminal, "--trim"),
        );
      }
      assert.equal(result.outcome, outcome, result.text);
      assert.match(result.text, text);
      const artifact = (file: string) =>
        JSON.parse(readFileSync(join(host.root, run.id, file), "utf8"));
      assert.deepEqual(artifact("profile.json"), {
        marker: "from-wrapper",
        cwd: f.cwd,
      });
      assert.equal(artifact("ready.json").terminal, run.terminal);
      assert.equal(artifact("ready.json").rexSession, f.session);
      await host.acknowledge(run.id);
    }
    assert.equal(host.active, false);
    assert.deepEqual((await inspectOther()).windows, beforeOther);
  },
);

test(
  "client approval for muting is optional",
  { timeout: 30_000 },
  async (t) => {
    const f = await fixture(t);
    const [denied, allowed, cli, disconnected] = Array.from(
      { length: 4 },
      () => `client:${randomUUID()}`,
    );
    const target = (
      client_id: string,
      kind = "app",
      connection_state = "connected",
    ) => ({
      client_id,
      info: { kind },
      connection_state,
    });
    const shim = join(f.dir, "mute-rex");
    const calls = join(f.dir, "mute-calls");
    writeFileSync(
      join(f.dir, "mute-clients.json"),
      JSON.stringify({
        clients: [
          target(denied!),
          target(allowed!),
          target(cli!, "cli"),
          target(disconnected!, "app", "disconnected"),
          target("short-id"),
        ],
      }),
    );
    writeFileSync(
      shim,
      `#!/bin/sh
for arg do
  case "$arg" in
    client)
      printf 'list\\n' >> '${calls}'
      exec cat '${join(f.dir, "mute-clients.json")}' ;;
    -C)
      while [ "$1" != -C ]; do shift; done
      printf '%s %s %s\\n' "$2" "$4" "$6" >> '${calls}'
      [ "$2" != '${denied}' ] ; exit "$?" ;;
    api|whoami|events|wait|capture) break ;;
  esac
done
exec rex "$@"
`,
      { mode: 0o700 },
    );
    const normal = new Host({ ...f.options, rex: shim });
    t.after(() => normal.shutdown(true));
    await normal.start();
    const first = await normal.launch({
      ...model,
      task: "fixture",
      cwd: f.cwd,
    });
    const report = await until(
      () => f.results.find(({ run }) => run.id === first.id),
      "normal report",
    );
    assert.equal(report.result.outcome, "completed");
    assert.equal(existsSync(calls), false);
    await normal.acknowledge(first.id);
    await normal.shutdown(true);

    const muted = new Host({
      ...f.options,
      rex: shim,
      config: parseConfig({ terminal: { mute: true } }),
    });
    t.after(() => muted.shutdown(true));
    await muted.start();
    const child = await muted.launch({ ...model, task: "fixture", cwd: f.cwd });
    assert.ok(child.window && child.window !== f.parentWindow);
    const args = JSON.stringify({
      session_id: f.session,
      window_id: child.window,
      muted: true,
    });
    assert.deepEqual(
      readFileSync(calls, "utf8").trim().split("\n").sort(),
      [
        "list",
        `${allowed} client.tab.mute ${args}`,
        `${denied} client.tab.mute ${args}`,
      ].sort(),
    );
    const mutedReport = await until(
      () => f.results.find(({ run }) => run.id === child.id),
      "muted report",
    );
    assert.equal(mutedReport.result.outcome, "completed");
  },
);

test(
  "ready file recovers an ambiguous launch without retry",
  { timeout: 30_000 },
  async (t) => {
    const f = await fixture(t);
    const shim = join(f.dir, "forget-create-reply");
    writeFileSync(
      shim,
      `#!/bin/sh
for arg do
  if [ "$arg" = session.new_window ]; then
    rex "$@" >/dev/null || exit "$?"
    printf '{'
    exit
  fi
done
exec rex "$@"
`,
      { mode: 0o700 },
    );
    const host = new Host({ ...f.options, rex: shim });
    t.after(() => host.shutdown(true));
    await host.start();
    const run = await host.launch({ ...model, task: "SLOW_CHILD", cwd: f.cwd });
    assert.equal(run.phase, "uncertain");
    assert.equal(run.terminal, null);
    const terminal = await until(
      () => host.runs.get(run.id)?.terminal,
      "child-owned block ID",
    );
    assert.ok(terminal);
    assert.equal((await f.inspect()).windows.length, 2);
    assert.equal((await host.cancel(run.id)).confirmed, true);
    const report = await until(() => f.results[0], "cancellation result");
    assert.equal(report.result.outcome, "cancelled");
    assert.deepEqual(
      (await f.blocks()).map((b) => b.block_id),
      [f.parent],
    );
  },
);

test(
  "interrupt and reload preserve Pi; cancel preserves a sibling split",
  { timeout: 30_000 },
  async (t) => {
    const f = await fixture(t);
    const host = await f.host(true);
    const run = await host.launch({ ...model, task: "SLOW_CHILD", cwd: f.cwd });
    assert.ok(run.terminal && run.window);
    await until(
      () => host.runs.get(run.id)?.status === "working",
      "Rex program status",
    );
    await until(() => f.requests.length > 0, "live provider request");
    await host.interrupt(run.id);
    await until(() => f.aborted() === 1, "Pi aborted the ongoing request");
    assert.equal(f.results.length, 0);
    assert.ok((await f.blocks()).some((b) => b.block_id === run.terminal));
    const split = JSON.parse(
      await f.rex(
        "split",
        "-s",
        f.session,
        "-b",
        run.terminal,
        "--split=right",
        "--focus=false",
        "--shell=none",
        "--json",
        "--",
        ...keeper,
      ),
    ).block_ids[0];
    await host.shutdown(true);
    const recovered = await f.host();
    assert.equal(recovered.runs.get(run.id)?.terminal, run.terminal);
    assert.equal(recovered.runs.get(run.id)?.phase, "interrupted");
    assert.equal((await recovered.cancel(run.id)).confirmed, true);
    const report = await until(() => f.results[0], "cancel result");
    assert.equal(report.result.outcome, "cancelled");
    const ids = (await f.blocks()).map((b) => b.block_id);
    assert.ok(ids.includes(f.parent) && ids.includes(split));
    assert.ok(!ids.includes(run.terminal));
    assert.equal((await f.inspect()).active_window_id, f.parentWindow);
    await recovered.acknowledge(run.id);
    await recovered.shutdown(true);
    const again = await f.host();
    assert.equal(again.active, false);
    assert.equal(f.results.length, 1);
  },
);

test(
  "retained quick startup failure is reported; wrong parent IDs fail closed",
  { timeout: 30_000 },
  async (t) => {
    const f = await fixture(t);
    const invalid = new Host({
      ...f.options,
      parent: "block:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    });
    await assert.rejects(invalid.start(), /not a local terminal/);
    const host = new Host({
      ...f.options,
      config: parseConfig({
        piCommand: [process.execPath, "-e", "process.exit(7)"],
      }),
    });
    t.after(() => host.shutdown(true));
    await host.start();
    await host.launch({ ...model, task: "Do not start Pi", cwd: f.cwd });
    const result = (await until(() => f.results[0], "startup failure")).result;
    assert.equal(result.outcome, "failed");
    assert.match(result.text, /without a result/);
  },
);

test(
  "a published report waits for Rex exit, including after supervision reload",
  { timeout: 30_000 },
  async (t) => {
    const f = await fixture(t);
    const config = parseConfig({
      piCommand: [
        process.execPath,
        "-e",
        `
    const { writeFileSync } = require("node:fs");
    const dir = process.env.PI_REXLINGS_RUN_DIR;
    writeFileSync(dir + "/result.json", JSON.stringify({
      version: 1, id: dir.split("/").pop(), outcome: "completed",
      text: "Saved before exit", session: null,
    }));
    setInterval(() => {}, 10000);
  `,
        "--",
      ],
    });
    const first = new Host({ ...f.options, config });
    t.after(() => first.shutdown(true));
    await first.start();
    const run = await first.launch({
      ...model,
      task: "Held child",
      cwd: f.cwd,
    });
    assert.ok(run.terminal);
    await until(() => {
      try {
        return readFileSync(join(first.root, run.id, "result.json"), "utf8");
      } catch {
        return undefined;
      }
    }, "report published before exit");
    await first.shutdown(true);

    const recovered = await f.host();
    assert.equal(f.results.length, 0);
    assert.equal(recovered.active, true);
    await f.rex("block", "close", "-s", f.session, run.terminal);
    const { result } = await until(
      () => f.results[0],
      "report after block exit",
    );
    assert.equal(result.outcome, "completed");
    assert.equal(result.text, "Saved before exit");
    await recovered.acknowledge(run.id);
    await recovered.shutdown(true);
    await f.host();
    assert.equal(f.results.length, 1);
  },
);
