import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  atomicJson,
  childResult,
  optionalJson,
  parseResult,
  parseRun,
  privateDirectory,
  rexId,
  saveRun,
  uuid,
  type ChildResult,
  type FinishedRun,
  type LiveRun,
  type Run,
  type Thinking,
} from "./artifacts.ts";
import { capabilities } from "./capabilities.ts";
import { Channel, remotePath } from "./channel.ts";
import { checkpoint, restoreCheckpoint } from "./checkpoints.ts";
import {
  absolutePath,
  agentDirectory,
  object,
  terminalName,
  type Config,
} from "./config.ts";
import {
  decodeFrame,
  encodeFrame,
  parseTask,
  piCommand,
  readyLine,
  type Task,
} from "./launch.ts";
import {
  messageLimit,
  parseEvent,
  type Command,
  type Envelope,
  type Mode,
} from "./mail.ts";
import { launchOptions, type Options } from "./options.ts";
import { claimSession, sessionKey } from "./ownership.ts";
import { SharedRecord } from "./record.ts";
import { Rex, type Block } from "./rex.ts";
import { Routing, type Trigger } from "./routing.ts";
import {
  nixRuntimeStarting,
  runtimeBundle,
  runtimeCommand,
  runtimeStartupMs,
} from "./runtime.ts";
import { prepareSession, type PiSession } from "./sessions.ts";
import { enqueue, saveAnswer, taskStatus, taskText } from "./tasks.ts";
import { readUsage } from "./usage.ts";
import { changes, prepareWorkspace } from "./workspace.ts";

export type Notification = Extract<Envelope, { kind: "report" | "message" }>;

export interface Launch extends Options {
  piSession?: PiSession;
  persistent?: boolean;
  sharedRecord?: boolean;
  sendTo?: string[];
  task?: string;
  name?: string;
  session?: string;
  host?: string;
  cwd: string;
  model: string;
  thinking: Thinking;
}

export interface HostOptions {
  session: string;
  rexSession: string;
  parent: string;
  config: Config;
  directory?: string;
  env?: NodeJS.ProcessEnv;
  rex?: string;
  sessionFile?: string;
  onEvent?: (run: Run, event: Notification, path: string) => void;
  onResult: (run: FinishedRun, path: string) => void;
  onChange?: () => void;
}

type Snapshot = { instance: string; hostId: string } & (
  | { missing: false; blocks: ReadonlyMap<string, Block> }
  | { missing: true }
);

type Destination = Pick<Run, "rexSession" | "remoteHost">;

type HostState =
  | { kind: "idle" }
  | { kind: "active"; release: () => void }
  | { kind: "stopping"; done: Promise<void> };

type RunPatch = Partial<Omit<Run, "phase" | "result">> &
  (
    | { phase?: LiveRun["phase"]; result?: never }
    | Pick<FinishedRun, "phase" | "result">
  );

const reconcileIntervalMs = 3_000;

function destinationKey({ rexSession, remoteHost }: Destination): string {
  return `${remoteHost ?? ""}/${rexSession}`;
}

function isIdle(run: Run): boolean {
  return Boolean(
    run.persistent &&
      run.activity === "idle" &&
      !run.assignment &&
      !run.queue?.length,
  );
}

export class Host {
  readonly owner: string;
  readonly root: string;
  readonly record: SharedRecord;
  readonly #routing: Routing;
  problem: string | undefined;

  readonly #options: HostOptions;
  readonly #directory: string;
  readonly #rex: Rex;
  readonly #remotes = new Map<string, { registration: string; rex: Rex }>();
  #localHost: string | undefined;

  #state: HostState = { kind: "idle" };
  #queue: Promise<void> = Promise.resolve();
  #timer: NodeJS.Timeout | undefined;
  readonly #events = new Map<string, ChildProcess>();

  readonly #runs = new Map<string, Run>();
  readonly #pending = new Map<string, { run: Run; event: Notification }>();
  readonly #queued = new Set<string>();
  #delivered: ReadonlySet<string> = new Set();

  constructor(options: HostOptions) {
    if (!rexId(options.rexSession, "session"))
      throw new Error("Missing full Rex session ID");
    if (!rexId(options.parent, "block"))
      throw new Error("Missing full REX_BLOCK ID");
    this.#options = options;
    this.#rex = new Rex(options.env ?? process.env, options.rex);
    this.#directory = options.directory ?? agentDirectory(options.env);
    this.owner = sessionKey(options.session);
    this.root = join(this.#directory, "rexlings", "runs", this.owner);
    this.record = new SharedRecord(this.root);
    this.#routing = new Routing(this.root);
  }

  get runs(): ReadonlyMap<string, Readonly<Run>> {
    return this.#runs;
  }

  get active(): boolean {
    return this.#runs
      .values()
      .some((r) => !r.persistent && (r.phase !== "finished" || !r.delivered));
  }

  get #stopping(): boolean {
    return this.#state.kind === "stopping";
  }

  async start(delivered: ReadonlySet<string> = new Set()): Promise<void> {
    const snapshot = await this.#snapshot(this.#options);
    const release = claimSession(this.#directory, this.#options.session);
    this.#state = { kind: "active", release };
    try {
      this.#restore(delivered);
      await this.#serial(() => this.#refresh(snapshot));
    } catch (error) {
      await this.shutdown(true);
      throw error;
    }
  }

  async hosts(): Promise<string[]> {
    return (await this.#rex.hosts()).map(({ name }) => name);
  }

  async sessions(host?: string) {
    const { rex } = await this.#identify(host);
    return (await rex.sessions()).map((session) => ({
      ...session,
      current: host === undefined && session.id === this.#options.rexSession,
    }));
  }

  createSession(name: string, host?: string) {
    return this.#serial(async () => {
      if (this.#stopping) throw new Error("Rexlings is shutting down");
      if (
        !name.trim() ||
        Buffer.byteLength(name) > 128 ||
        /[\x00-\x1f\x7f]/.test(name)
      )
        throw new Error(
          "Session names must be nonempty, printable and at most 128 bytes",
        );
      return (await this.#identify(host)).rex.createSession(name);
    });
  }

  launch(input: Launch): Promise<Run> {
    return this.#launch(input);
  }

  #launch(input: Launch, history?: string): Promise<Run> {
    return this.#serial(async () => {
      if (this.#state.kind !== "active") throw new Error("Host not active");
      const options = launchOptions(input);

      let cwd: string;
      if (input.host !== undefined) {
        if (!input.session || !absolutePath(input.cwd))
          throw new Error(
            "Remote launch requires an explicit session and absolute cwd",
          );
        if (input.piSession && input.piSession.mode !== "new")
          throw new Error("Pi history selection requires a local destination");
        cwd = input.cwd;
      } else {
        cwd = resolve(input.cwd);
        if (!statSync(cwd).isDirectory())
          throw new Error(`Not a directory: ${cwd}`);
      }

      const sendTo = this.#targets(input.sendTo ?? []);
      if (
        input.task === undefined
          ? !input.persistent
          : !input.task.trim() || input.task.length > 100_000
      )
        throw new Error("Task must contain 1–100000 characters");
      if (
        input.name &&
        (input.name.length > 80 || /[\x00-\x1f\x7f]/.test(input.name))
      )
        throw new Error("Task labels must be at most 80 printable characters");

      let rexSession = this.#options.rexSession;
      if (input.session !== undefined) {
        const sessions = await this.sessions(input.host);
        const matches = rexId(input.session, "session")
          ? sessions.filter((s) => s.id === input.session)
          : sessions.filter((s) => s.name === input.session);
        if (matches.length !== 1)
          throw new Error(
            (matches.length ? "Ambiguous" : "Unknown") +
              ` Rex session: ${input.session}. Use rex_sessions_list.`,
          );
        rexSession = matches[0]!.id;
      }

      const destination: Destination = {
        rexSession,
        ...(input.host !== undefined && { remoteHost: input.host }),
      };
      const snapshot = await this.#snapshot(destination);
      if (snapshot.missing)
        throw new Error(`Rex session disappeared: ${rexSession}`);

      const rex = this.#server(input.host);
      const bundle = input.host !== undefined ? runtimeBundle() : undefined;
      const used = new Set([
        "parent",
        ...snapshot.blocks.values().map((b) => b.label),
        ...this.runs.values().map((r) => r.name),
      ]);
      const common = {
        version: 1 as const,
        name: terminalName(this.#options.config.terminal, input.name, used),
        rexSession,
        cwd,
        model: input.model,
        thinking: input.thinking,
        ...options,
        ...(input.task && { assignment: randomUUID() }),
        persistent: input.persistent ?? false,
        sharedRecord: input.sharedRecord ?? false,
        sendTo,
      };
      const run: Run = {
        ...common,
        id: randomUUID(),
        owner: this.owner,
        taskName: input.name ?? "",
        created: Date.now(),
        instance: snapshot.instance,
        ...destination,
        ...(bundle && {
          remoteHostId: snapshot.hostId,
          runtime: bundle.digest,
        }),
        window: null,
        terminal: null,
        cancelled: false,
        delivered: false,
        phase: "starting",
        ...(input.persistent && { activity: "starting" as const }),
        status: null,
        problem: null,
        result: null,
      };
      const task = parseTask({
        ...common,
        ...(history && { importHistory: true }),
        text: !input.task
          ? ""
          : `${input.task}\n\nYou are a delegated child. ` +
            "Do not launch agents. Do not push, merge, deploy or remove " +
            "worktrees unless the task explicitly authorizes it. " +
            (input.resultSpec
              ? "Finish with rex_submit. "
              : "Give your final answer normally; delivery is automatic. ") +
            "Use caller_ping if blocked.\n",
      });

      const directory = join(this.root, run.id);
      privateDirectory(directory);
      if (run.assignment)
        atomicJson(join(directory, "task-" + run.assignment + ".json"), {
          text: input.task,
          priority: 0,
          created: run.created,
        });
      if (task.workspace && !bundle) {
        cwd = await prepareWorkspace(directory, cwd, task.workspace);
        run.cwd = task.cwd = cwd;
      }
      const plan = bundle
        ? {
            kind: "remote" as const,
            argv: runtimeCommand(
              bundle.digest,
              "launch",
              run.id,
              rexSession,
              bundle.payload,
            ),
            frame: encodeFrame(task),
          }
        : this.#localLaunch(directory, cwd, task, input.piSession);
      if (plan.kind === "local") run.sessionFile = plan.sessionFile;

      atomicJson(join(directory, "task.json"), task);
      writeFileSync(join(directory, "task.md"), task.text, {
        mode: 0o600,
        flag: "wx",
      });
      saveRun(this.root, run);
      this.#runs.set(run.id, run);
      this.#subscribe(run);

      try {
        const location = await rex.launch(
          rexSession,
          run.name,
          plan.kind === "local" ? cwd : undefined,
          plan.argv,
        );
        this.#update(run, location);
        if (this.#options.config.terminal.mute)
          await rex.muteTab(rexSession, location.window).catch(() => {});
        if (plan.kind === "remote")
          await this.#feedTask(
            rex,
            run,
            location.terminal,
            plan.frame,
            history,
          );
        this.#update(run, { phase: "running" });
      } catch (error) {
        // Neither an unanswered create nor a partial task feed can be replayed.
        this.#update(run, { phase: "uncertain", problem: detail(error) });
      }

      this.#wake();
      return structuredClone(run);
    });
  }

  assign(target: string, text: string, priority = 0) {
    return this.#serial(async () => {
      const run = this.#find(target);
      const { id, queue } = enqueue(
        join(this.root, run.id),
        run,
        text,
        priority,
      );
      this.#update(run, { queue });
      this.#wake();
      return { id, agent: run.id, phase: "queued" };
    });
  }

  task(target: string, id: string) {
    const run = this.#find(target);
    return taskStatus(join(this.root, run.id), run, id);
  }

  group(name: string, members?: string[]) {
    if (members) {
      const ids = members.map((m) => this.#find(m).id);
      this.#routing.group(name, ids);
      return { name, members: [...new Set(ids)] };
    }
    return { name, members: this.#routing.members(name) };
  }

  subscribe(agent: string, source: string, events: Trigger[]) {
    const target = this.#find(agent);
    const sender = this.#find(source);
    if (
      events.length &&
      (!target.persistent ||
        target.phase === "finished" ||
        sender.phase === "finished")
    )
      throw new Error("Expected live agents and a persistent subscriber");
    this.#routing.subscribe({ source: sender.id, target: target.id, events });
  }

  async capabilities(host?: string, session?: string) {
    const env = this.#options.env ?? process.env;
    if (host === undefined) return capabilities(env);
    if (!rexId(session, "session"))
      throw new Error("Expected remote session ID");
    const { rex } = await this.#identify(host);
    return capabilities(env, { rex, session });
  }

  async inspect(agent: string, artifact: "changes" | "usage") {
    const run = this.#find(agent);
    if (run.remoteHost) {
      await this.#verifyRemote(run);
      return this.#readRemote(run, artifact);
    }
    const directory = join(this.root, run.id);
    return artifact === "changes" ? changes(directory) : readUsage(directory);
  }

  checkpoint(agent: string, workspace = false, suspend = false) {
    return this.#serial(async () => {
      const run = this.#find(agent);
      if (run.remoteHost) throw new Error("Expected a local agent");
      if (run.phase !== "finished")
        await this.#observe(run, await this.#snapshot(run));
      if (run.queue?.length || (run.assignment && run.phase !== "finished"))
        throw new Error("Finish pending tasks before checkpointing");
      const saved = await checkpoint(this.root, run, workspace);
      if (suspend && run.phase !== "finished") {
        await this.#cancelRun(run, this.#snapshot(run));
        this.#wake();
        const closed = this.#runs.get(run.id);
        return { ...saved, suspended: closed?.result?.outcome === "cancelled" };
      }
      return saved;
    });
  }

  async restore(
    id: string,
    task?: string,
    destination?: { host: string; session: string; cwd: string },
  ) {
    const saved = await restoreCheckpoint(this.root, id, task, !!destination);
    if (!destination) return this.launch(saved);
    const { piSession, ...launch } = saved;
    if (piSession?.mode !== "clone") throw new Error("No history to migrate");
    return this.#launch({ ...launch, ...destination }, piSession.source);
  }

  message(
    target: string,
    text: string,
    mode: Mode = "followUp",
  ): Promise<void> {
    return this.#serial(async () => {
      if (!text.trim() || text.length > messageLimit)
        throw new Error("Invalid message");
      const members = target.startsWith("@")
        ? this.#routing.members(target.slice(1))
        : [target];
      for (const member of members)
        await this.#send(this.#find(member), {
          kind: "message",
          id: randomUUID(),
          from: "parent",
          text,
          mode,
        });
    });
  }

  permissions(target: string, targets: string[]): Promise<string[]> {
    return this.#serial(async () => {
      const run = this.#find(target);
      const sendTo = this.#targets(targets);
      if (sendTo.includes(run.name)) throw new Error("Cannot message self");
      await this.#send(run, { kind: "permissions", sendTo });
      this.#update(run, { sendTo });
      return sendTo;
    });
  }

  interrupt(target: string): Promise<{ sent: true; run: Run }> {
    return this.#serial(async () => {
      const run = this.#find(target);
      if (run.cancelled) throw new Error(`${run.name} is being cancelled`);
      try {
        const block = await this.#observe(run, await this.#snapshot(run));
        if (!block)
          throw new Error(`${run.name} has no confirmed live Rex block`);
        await this.#server(run.remoteHost).interrupt(run.rexSession, block);
        this.#update(run, { phase: "interrupted" });
      } finally {
        this.#wake();
      }
      return { sent: true, run: structuredClone(run) };
    });
  }

  cancel(target: string): Promise<{ confirmed: boolean; run: Run }> {
    return this.#serial(async () => {
      const run = this.#find(target);
      if (run.phase !== "finished")
        await this.#cancelRun(run, this.#snapshot(run));
      this.#wake();
      return {
        confirmed: run.result?.outcome === "cancelled",
        run: structuredClone(run),
      };
    });
  }

  acknowledge(id: string): Promise<void> {
    return this.#serial(async () => {
      const pending = this.#pending.get(id);
      if (pending) {
        rmSync(join(this.root, pending.run.id, `pending-${id}.json`), {
          force: true,
        });
        this.#pending.delete(id);
        this.#queued.delete(id);
        return;
      }
      const run = this.#runs.get(id);
      if (run?.phase === "finished") {
        this.#update(run, { delivered: true });
        this.#queued.delete(id);
      }
    });
  }

  shutdown(preserve: boolean): Promise<void> {
    if (this.#state.kind === "stopping") return this.#state.done;
    const release =
      this.#state.kind === "active" ? this.#state.release : undefined;
    clearTimeout(this.#timer);
    for (const session of this.#events.keys()) this.#unsubscribe(session);

    const done = this.#serial(async () => {
      if (preserve) return;
      const live = [...this.#runs.values()].filter(
        (r) => !r.persistent && r.phase !== "finished",
      );
      for (const runs of Map.groupBy(live, destinationKey).values()) {
        const snapshot = this.#snapshot(runs[0]!);
        for (const run of runs) await this.#cancelRun(run, snapshot);
      }
      const unresolved = live.filter((r) => r.phase !== "finished");
      if (unresolved.length)
        throw new Error(
          "Rexlings could not confirm exit of: " +
            unresolved.map((r) => r.name).join(", "),
        );
    }).finally(() => release?.());

    this.#state = { kind: "stopping", done };
    return done;
  }

  #restore(delivered: ReadonlySet<string>): void {
    this.#delivered = delivered;
    privateDirectory(this.root);
    this.#routing.load();
    for (const entry of readdirSync(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !uuid.test(entry.name)) continue;
      const value = optionalJson(join(this.root, entry.name, "run.json"));
      if (value === undefined) continue;
      const run = parseRun(
        value,
        this.owner,
        entry.name,
        this.#options.rexSession,
      );
      if (delivered.has(run.id)) run.delivered = true;

      const directory = join(this.root, run.id);
      for (const file of readdirSync(directory)) {
        if (!file.startsWith("pending-") || !file.endsWith(".json")) continue;
        const path = join(directory, file);
        const event = parseEvent(optionalJson(path), run.id);
        if (delivered.has(event.id)) rmSync(path);
        else if (event.kind === "report" || event.kind === "message")
          this.#pending.set(event.id, { run, event });
      }

      run.status = null;
      this.#runs.set(run.id, run);
    }
  }

  #localLaunch(
    directory: string,
    cwd: string,
    task: Task,
    piSession: PiSession | undefined,
  ) {
    const sessionFile = prepareSession(
      piSession ?? { mode: "new" },
      directory,
      cwd,
      this.#options.sessionFile,
    );
    if (
      this.runs
        .values()
        .some((r) => r.phase !== "finished" && r.sessionFile === sessionFile)
    )
      throw new Error("Pi session is already live");

    return {
      kind: "local" as const,
      sessionFile,
      argv: piCommand(
        this.#options.config.piCommand,
        this.#options.env ?? process.env,
        this.#directory,
        directory,
        task,
        sessionFile,
      ),
    };
  }

  async #feedTask(
    rex: Rex,
    run: Run,
    terminal: string,
    frame: string,
    history?: string,
  ): Promise<void> {
    const started = Date.now();
    let startupMs = 5_000;
    for (;;) {
      const screen = await rex.capture(run.rexSession, terminal);
      const lines = screen.split("\n");
      if (lines.includes(readyLine(run.id))) break;
      if (lines.includes(nixRuntimeStarting)) startupMs = runtimeStartupMs;
      if (
        Date.now() - started >= startupMs ||
        (await rex.exited(run.rexSession, terminal)) !== null
      )
        throw new Error(
          "Rexlings launcher not ready: " + screen.trim().slice(0, 500),
        );
      await delay(60);
    }
    if (history) {
      const ready = await this.#readReady(run);
      if (!ready?.remoteDirectory) throw new Error("Missing import directory");
      await rex.copy(
        history,
        ":" + join(ready.remoteDirectory, "session.jsonl"),
      );
    }
    for (let start = 0; start < frame.length; start += 16_384)
      await rex.write(
        run.rexSession,
        terminal,
        frame.slice(start, start + 16_384),
      );
  }

  #targets(targets: string[]): string[] {
    return [
      ...new Set(
        targets.map((to) => {
          if (to === "parent") return to;
          const run = this.#find(to);
          if (run.phase === "finished") throw new Error(`${to} is closed`);
          return run.name;
        }),
      ),
    ];
  }

  async #readReady(run: Run) {
    const ready = run.remoteHost
      ? await this.#readRemote(run, "ready")
      : optionalJson(join(this.root, run.id, "ready.json"));
    if (ready === undefined) return;
    if (
      !object(ready) ||
      ready.id !== run.id ||
      ready.rexSession !== run.rexSession ||
      !rexId(ready.terminal, "block") ||
      (run.terminal && ready.terminal !== run.terminal)
    )
      throw new Error("Child ready file does not match the Rex launch");
    return {
      terminal: ready.terminal,
      ...(run.remoteHost && {
        remoteDirectory: remotePath(ready.directory, run.id),
      }),
    };
  }

  async #channel(run: Run): Promise<Channel> {
    const local = join(this.root, run.id);
    if (!run.remoteHost) return new Channel(local);
    let directory = run.remoteDirectory;
    if (!directory) {
      const ready = await this.#readReady(run);
      if (!ready?.remoteDirectory)
        throw new Error("Remote mailbox is not ready");
      directory = ready.remoteDirectory;
      this.#update(run, { remoteDirectory: directory });
    }
    return new Channel(local, {
      directory: remotePath(directory, run.id),
      rex: this.#server(run.remoteHost),
    });
  }

  async #verifyRemote(run: Run): Promise<void> {
    if (!run.remoteHost) return;
    const { instance, hostId } = await this.#identify(run.remoteHost);
    if (run.instance !== instance || run.remoteHostId !== hostId)
      throw new Error("Remote Rex identity changed");
  }

  async #send(run: Run, command: Command): Promise<void> {
    if (this.#stopping || run.phase === "finished" || run.cancelled)
      throw new Error(`${run.name} is not available`);
    await this.#verifyRemote(run);

    const channel = await this.#channel(run);
    const sent = (run.sent ?? 0) + 1;
    await channel.send(sent, command);
    const active =
      command.kind === "assign" ||
      (command.kind === "message" && command.mode !== "nextTurn");
    this.#update(run, {
      sent,
      ...(active && run.phase === "interrupted" && { phase: "running" }),
      ...(active && run.activity && { activity: "working" }),
      ...(command.kind === "assign" && {
        assignment: command.id,
        queue: run.queue!.slice(1),
      }),
    });
  }

  async #exchange(run: LiveRun, live: boolean): Promise<void> {
    if (!run.persistent && !run.sharedRecord && !run.sendTo?.length) return;
    const channel = await this.#channel(run);
    for await (const event of channel.events(run.id, run.received ?? 0)) {
      if (this.#stopping) return;
      switch (event.kind) {
        case "activity":
          this.#update(run, { activity: event.state });
          break;
        case "report":
          if (run.persistent) {
            await channel.collect(event.result.outputs);
            if (event.result.assignment === run.assignment && run.assignment) {
              saveAnswer(join(this.root, run.id), event.result);
              this.#update(run, { assignment: null });
            }
            this.#update(run, { activity: "idle" });
            this.#notify(run, event);
            await this.#route(run, event.result, event.id);
          }
          break;
        case "note":
          if (
            run.sharedRecord &&
            (!run.policy?.record || run.policy.record === "write")
          )
            this.record.append(event.id, run.name, event.text);
          break;
        case "message":
          if (!run.sendTo?.includes(event.to)) break;
          if (event.to === "parent") this.#notify(run, event);
          else {
            const peer = this.#find(event.to);
            if (peer.phase !== "finished" && !peer.cancelled)
              await this.#send(peer, {
                kind: "message",
                id: event.id,
                from: run.name,
                text: event.text,
                mode: event.mode,
              });
          }
          break;
      }
      this.#update(run, { received: (run.received ?? 0) + 1 });
    }

    const next = run.queue?.[0];
    if (live && next && !run.assignment && run.activity === "idle") {
      const text = taskText(join(this.root, run.id), next.id);
      await this.#send(run, { kind: "assign", id: next.id, text });
    }

    if (live && run.sharedRecord && run.policy?.record !== "none") {
      const notes = this.record.read();
      const recordHead = notes.at(-1)?.id;
      if (recordHead && recordHead !== run.recordHead) {
        await this.#send(run, { kind: "record", notes });
        this.#update(run, { recordHead });
      }
    }
  }

  async #route(run: Run, result: ChildResult, id: string) {
    const targets = this.#routing.targets(
      run.id,
      result.outcome,
      Boolean(result.outputs?.length),
    );
    for (const agent of targets) {
      const target = this.#runs.get(agent);
      if (!target || target.cancelled || target.phase === "finished") continue;
      try {
        await this.#send(target, {
          kind: "message",
          id,
          from: "parent",
          mode: "followUp",
          text:
            "Subscribed event: " +
            JSON.stringify({
              agent: run.name,
              outcome: result.outcome,
              outputs: result.outputs,
              assignment: result.assignment,
            }),
        });
      } catch (error) {
        this.problem = "Event delivery failed: " + detail(error);
      }
    }
  }

  #notify(run: Run, event: Notification): void {
    if (this.#delivered.has(event.id)) return;
    atomicJson(join(this.root, run.id, `pending-${event.id}.json`), event);
    this.#pending.set(event.id, { run, event });
  }

  #flush(): void {
    for (const [id, { run, event }] of this.#pending) {
      if (this.#queued.has(id)) continue;
      try {
        this.#options.onEvent?.(run, event, join(this.root, run.id));
        this.#queued.add(id);
      } catch (error) {
        this.problem = detail(error);
      }
    }
  }

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(work);
    this.#queue = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  #wake(delayMs = 0): void {
    if (this.#stopping || (this.#timer && delayMs > 0)) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.#serial(() => this.#refresh());
    }, delayMs);
    this.#timer.unref();
  }

  #subscribe(destination: Destination): void {
    const key = destinationKey(destination);
    if (this.#events.has(key) || this.#stopping) return;
    const stream = this.#server(destination.remoteHost).events(
      destination.rexSession,
      (event) => {
        const run = this.#runs
          .values()
          .find((r) => destinationKey(r) === key && r.terminal === event.block);
        if (!run || run.phase === "finished") return;
        if (event.kind === "exit") this.#wake();
        else {
          run.status = event.state;
          this.#options.onChange?.();
        }
      },
      () => {
        if (this.#events.get(key) === stream) this.#events.delete(key);
      },
    );
    this.#events.set(key, stream);
  }

  #unsubscribe(session: string): void {
    this.#events.get(session)?.kill();
    this.#events.delete(session);
  }

  #server(host: string | undefined): Rex {
    if (host === undefined) return this.#rex;
    const remote = this.#remotes.get(host);
    if (!remote) throw new Error(`Rex host has not been verified: ${host}`);
    return remote.rex;
  }

  async #identify(host: string | undefined) {
    if (host === undefined) {
      const { host: hostId, instance } = await this.#rex.identity();
      this.#localHost = hostId;
      return { rex: this.#rex, instance, hostId };
    }
    const matches = (await this.#rex.hosts()).filter(
      (entry) => entry.name === host,
    );
    if (matches.length !== 1)
      throw new Error(
        `Rex host is not registered under an exact unique name: ${host}`,
      );
    const { registration } = matches[0]!;
    const previous = this.#remotes.get(host);
    const rex =
      previous?.registration === registration
        ? previous.rex
        : new Rex(this.#options.env ?? process.env, this.#options.rex, host);
    const { host: hostId, instance } = await rex.identity();
    this.#localHost ??= (await this.#rex.identity()).host;
    if (hostId === this.#localHost)
      throw new Error(`Remote selector ${host} resolved to the parent host`);
    this.#remotes.set(host, { registration, rex });
    return { rex, instance, hostId };
  }

  async #readRemote(
    run: Run,
    artifact: "ready" | "result" | "usage" | "changes",
  ): Promise<unknown> {
    if (!run.runtime)
      throw new Error("This run has no destination runtime recorded");
    const screen = await this.#server(run.remoteHost).readCommand(
      run.rexSession,
      runtimeCommand(run.runtime, "read", run.id, artifact),
      runtimeStartupMs,
    );
    // Nix can print progress before the launcher writes the frame.
    const value = decodeFrame(
      screen.slice(screen.lastIndexOf("\nrexlings ") + 1),
    );
    return value === null ? undefined : value;
  }

  async #snapshot({ rexSession, remoteHost }: Destination): Promise<Snapshot> {
    const { rex, instance, hostId } = await this.#identify(remoteHost);
    const ownsParent =
      remoteHost === undefined && rexSession === this.#options.rexSession;
    try {
      const blocks = await rex.blocks(rexSession);
      if (ownsParent && !blocks.get(this.#options.parent)?.serverTerminal)
        throw new Error(
          "REX_BLOCK is not a local terminal in this Rex session",
        );
      return { instance, hostId, missing: false, blocks };
    } catch (error) {
      if (
        ownsParent ||
        (await rex.sessions()).some((entry) => entry.id === rexSession)
      )
        throw error;
      return { instance, hostId, missing: true };
    }
  }

  async #refresh(initial?: Snapshot): Promise<void> {
    if (this.#stopping) return;
    this.problem = undefined;

    const pending = this.#runs.values().filter((r) => r.phase !== "finished");
    for (const runs of Map.groupBy(pending, destinationKey).values()) {
      const destination = runs[0]!;
      try {
        const snapshot =
          (!destination.remoteHost &&
          destination.rexSession === this.#options.rexSession
            ? initial
            : undefined) ?? (await this.#snapshot(destination));
        if (!snapshot.missing) this.#subscribe(destination);
        for (const run of runs) {
          if (run.cancelled) await this.#cancelRun(run, snapshot);
          else
            await this.#observe(run, snapshot).catch((error: unknown) => {
              this.#update(run, { problem: detail(error) });
            });
        }
      } catch (error) {
        for (const run of runs) this.#update(run, { problem: detail(error) });
        this.problem = detail(error);
      }
    }

    if (this.#stopping) return;
    this.#flush();
    for (const run of this.runs.values()) this.#deliver(run);

    const live = new Set(
      this.#runs
        .values()
        .filter((r) => r.phase !== "finished")
        .map(destinationKey),
    );
    for (const session of this.#events.keys())
      if (!live.has(session)) this.#unsubscribe(session);

    if (
      live.size ||
      this.#pending.keys().some((id) => !this.#queued.has(id)) ||
      this.runs.values().some((r) => !r.delivered && !this.#queued.has(r.id))
    )
      // Rex can exit before subscription or keep a failed terminal.
      this.#wake(reconcileIntervalMs);

    this.#options.onChange?.();
  }

  async #observe(
    run: Run,
    snapshot: Snapshot,
    cancelling = false,
  ): Promise<string | undefined> {
    if (run.phase === "finished") return;
    if (
      run.instance !== snapshot.instance ||
      (run.remoteHostId && run.remoteHostId !== snapshot.hostId)
    )
      throw new Error("Run belongs to a different Rex server or instance");

    let { terminal, window, phase } = run;
    if (!terminal && !snapshot.missing) {
      const ready = await this.#readReady(run);
      if (ready) {
        terminal = ready.terminal;
        if (ready.remoteDirectory)
          this.#update(run, { remoteDirectory: ready.remoteDirectory });
        phase = "running";
      }
    } else if (phase === "starting") {
      phase = "running";
    }

    if (!terminal && !snapshot.missing) return;
    if (
      terminal === this.#options.parent ||
      (terminal &&
        this.runs
          .values()
          .some((other) => other !== run && other.terminal === terminal))
    )
      throw new Error(
        "Run names a Rex block owned by another agent or its parent",
      );

    const block =
      !snapshot.missing && terminal ? snapshot.blocks.get(terminal) : undefined;
    if (block && !block.serverTerminal)
      throw new Error(
        "The run's block is not a terminal on the selected Rex server",
      );

    window ??= block?.window ?? null;
    if (!snapshot.missing && !block && !run.terminal) {
      // A ready file can postdate this snapshot. Confirm on the next.
      this.#update(run, { terminal, phase });
      this.#wake();
      return;
    }

    const exit =
      block && terminal
        ? await this.#server(run.remoteHost).exited(run.rexSession, terminal)
        : snapshot.missing
          ? "session closed"
          : "block closed";

    if ((!snapshot.missing || !run.remoteHost) && !run.cancelled && !cancelling)
      await this.#exchange(run, exit === null);
    if (exit === null) {
      this.#update(run, {
        terminal,
        window,
        phase,
        problem: run.cancelled ? run.problem : null,
      });
      return terminal ?? undefined;
    }

    // Only terminal reports require Rex to confirm exit.
    const result = await this.#collectResult(run, exit, snapshot.missing);
    this.#finishAssignment(run, result);
    const idle = isIdle(run) && result.outcome === "completed";
    this.#update(run, {
      terminal,
      window,
      phase: "finished",
      ...(idle && { delivered: true }),
      result,
      problem: null,
    });
    if (!idle) await this.#route(run, result, run.id);
  }

  async #collectResult(
    run: LiveRun,
    exit: string | number,
    missing: boolean,
  ): Promise<ChildResult> {
    if (run.cancelled)
      return childResult(run.id, "cancelled", "Cancelled by parent");
    const idle = isIdle(run) && (!missing || !run.remoteHost);
    const fallback = idle
      ? childResult(run.id, "completed", "Persistent agent closed while idle")
      : childResult(
          run.id,
          "failed",
          `Rex child ended without a result (${exit})`,
        );
    const file = join(this.root, run.id, "result.json");
    if (!run.remoteHost) {
      try {
        const payload = optionalJson(file);
        return payload === undefined ? fallback : parseResult(payload, run.id);
      } catch (error) {
        return childResult(
          run.id,
          "failed",
          "Cannot read child report: " + detail(error),
        );
      }
    }

    const saved = optionalJson(file);
    const payload =
      saved ?? (missing ? undefined : await this.#readRemote(run, "result"));
    if (payload === undefined)
      return missing
        ? {
            ...fallback,
            text: "Rex session removed. Reports remain on the remote host.",
          }
        : fallback;
    const result = parseResult(payload, run.id);
    if (saved === undefined) atomicJson(file, result);
    if (result.outputs?.length)
      await (await this.#channel(run)).collect(result.outputs);
    return result;
  }

  #finishAssignment(run: Run, result: ChildResult) {
    if (!run.assignment) return;
    result.assignment = run.assignment;
    saveAnswer(join(this.root, run.id), result);
  }

  async #cancelRun(
    run: Run,
    snapshot: Snapshot | Promise<Snapshot>,
  ): Promise<void> {
    try {
      const block = await this.#observe(run, await snapshot, true);
      if (run.phase === "finished") return;
      this.#update(run, { cancelled: true });
      if (!block)
        throw new Error(
          "No confirmed block ID; Rex may still be starting the child",
        );
      await this.#server(run.remoteHost).close(run.rexSession, block);
      const result = childResult(run.id, "cancelled", "Cancelled by parent");
      this.#finishAssignment(run, result);
      this.#update(run, {
        phase: "finished",
        problem: null,
        result,
      });
    } catch (error) {
      this.#update(run, {
        cancelled: true,
        problem: `Cancellation unconfirmed: ${detail(error)}`,
      });
    }
  }

  #update(run: Run, patch: RunPatch): void {
    if (Object.entries(patch).every(([k, v]) => run[k as keyof Run] === v))
      return;
    const next: Run = Object.assign({ ...run }, patch);
    saveRun(this.root, next);
    Object.assign(run, patch);
  }

  #deliver(run: Run): void {
    if (
      run.phase !== "finished" ||
      !run.result ||
      run.delivered ||
      this.#queued.has(run.id)
    )
      return;
    this.#queued.add(run.id);
    try {
      this.#options.onResult(structuredClone(run), join(this.root, run.id));
    } catch (error) {
      this.#queued.delete(run.id);
      this.problem = `Result delivery failed: ${detail(error)}`;
    }
  }

  #find(target: string): Run {
    const exact = this.#runs.get(target);
    if (exact) return exact;
    const matches = this.#runs
      .values()
      .filter((r) => r.name === target)
      .take(2)
      .toArray();
    if (matches.length === 1) return matches[0]!;
    throw new Error(`Unknown or ambiguous owned agent: ${target}`);
  }
}

function detail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
