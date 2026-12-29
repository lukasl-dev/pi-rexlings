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
  type ConnectedRun,
  type DisconnectedRun,
  type FinishedRun,
  type LiveRun,
  type RetiredOutcome,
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
import {
  InstanceChanged,
  Rex,
  type Block,
  type ServerIdentity,
} from "./rex.ts";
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

type Snapshot = ServerIdentity &
  ({ missing: false; blocks: ReadonlyMap<string, Block> } | { missing: true });

type Destination = Pick<Run, "rexSession" | "remoteHost">;

type HostState =
  | { kind: "idle" }
  | { kind: "active"; release: () => void }
  | { kind: "stopping"; done: Promise<void> };

type ObserveMode = "reconcile" | "cancel";

type IdentityMatch = "match" | "host_changed" | "instance_changed";

type Observation =
  | { kind: "live"; run: ConnectedRun; block: string }
  | { kind: "pending"; run: ConnectedRun }
  | { kind: "disconnected"; run: DisconnectedRun; reason: string }
  | { kind: "finished"; run: FinishedRun };

type LiveRunPatch<T extends LiveRun> = Partial<
  Pick<
    ConnectedRun,
    | "phase"
    | "window"
    | "terminal"
    | "cancelled"
    | "status"
    | "activity"
    | "assignment"
    | "queue"
    | "sendTo"
    | "received"
    | "sent"
    | "recordHead"
    | "remoteDirectory"
  > & {
    problem: [T] extends [ConnectedRun] ? string | null : string;
  }
>;

type FinishPatch = {
  result: ChildResult;
  terminal?: string | null;
  window?: string | null;
  status?: string | null;
  problem?: string | null;
  delivered?: boolean;
  forgotten?: boolean;
};

type FinishedRunPatch = Partial<Pick<FinishedRun, "delivered" | "forgotten">>;

const reconcileIntervalMs = 3_000;

function destinationKey({ rexSession, remoteHost }: Destination): string {
  return `${remoteHost ?? ""}/${rexSession}`;
}

function matchIdentity(run: LiveRun, server: ServerIdentity): IdentityMatch {
  const expectedHost = run.remoteHostId ?? run.localHostId;
  if (expectedHost && expectedHost !== server.host) return "host_changed";
  if (run.instance !== server.instance) return "instance_changed";
  return "match";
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
  readonly #pending = new Map<string, { runId: string; event: Notification }>();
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

  list(): Run[] {
    // Keep forgotten names reserved: old grants address peers by name.
    return this.#runs
      .values()
      .filter((run) => !run.forgotten)
      .toArray();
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
      let run: ConnectedRun = {
        ...common,
        id: randomUUID(),
        owner: this.owner,
        taskName: input.name ?? "",
        created: Date.now(),
        instance: snapshot.instance,
        ...(!bundle && { localHostId: snapshot.host }),
        ...destination,
        ...(bundle && {
          remoteHostId: snapshot.host,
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
        run = this.#updateLive(run, location);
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
        run = this.#updateLive(run, { phase: "running" });
      } catch (error) {
        // Neither an unanswered create nor a partial task feed can be replayed.
        run = this.#updateLive(run, {
          phase: "uncertain",
          problem: detail(error),
        });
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
      if (run.phase !== "finished") this.#updateLive(run, { queue });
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
      let run = this.#find(agent);
      if (run.remoteHost) throw new Error("Expected a local agent");

      if (run.phase !== "finished") {
        const observed = await this.#observe(run, await this.#snapshot(run));
        run = observed.run;
      }

      if (run.queue?.length || (run.assignment && run.phase !== "finished"))
        throw new Error("Finish pending tasks before checkpointing");

      const saved = await checkpoint(this.root, run, workspace);
      if (suspend && run.phase !== "finished") {
        const closed = await this.#cancelRun(run, this.#snapshot(run));
        this.#wake();
        return { ...saved, suspended: closed.result?.outcome === "cancelled" };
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
      for (const member of members) {
        const run = this.#find(member);
        if (run.phase === "finished")
          throw new Error(`${run.name} is not available`);
        await this.#send(run, {
          kind: "message",
          id: randomUUID(),
          from: "parent",
          text,
          mode,
        });
      }
    });
  }

  permissions(target: string, targets: string[]): Promise<string[]> {
    return this.#serial(async () => {
      const run = this.#find(target);
      if (run.phase === "finished")
        throw new Error(`${run.name} is not available`);
      const sendTo = this.#targets(targets);
      if (sendTo.includes(run.name)) throw new Error("Cannot message self");
      const sent = await this.#send(run, { kind: "permissions", sendTo });
      this.#updateLive(sent, { sendTo });
      return sendTo;
    });
  }

  interrupt(target: string): Promise<{ sent: true; run: Run }> {
    return this.#serial(async () => {
      const run = this.#find(target);
      if (run.phase === "finished")
        throw new Error(`${run.name} has no confirmed live Rex block`);
      if (run.cancelled) throw new Error(`${run.name} is being cancelled`);

      let updated: Run;
      try {
        const observed = await this.#observe(run, await this.#snapshot(run));
        if (observed.kind !== "live")
          throw new Error(
            observed.kind === "disconnected"
              ? observed.reason
              : `${run.name} has no confirmed live Rex block`,
          );

        await this.#server(observed.run.remoteHost).interrupt(
          observed.run.rexSession,
          observed.block,
        );
        updated = this.#updateLive(observed.run, { phase: "interrupted" });
      } finally {
        this.#wake();
      }

      return { sent: true, run: structuredClone(updated) };
    });
  }

  cancel(target: string): Promise<{ confirmed: boolean; run: Run }> {
    return this.#serial(async () => {
      const found = this.#find(target);
      const run =
        found.phase === "finished"
          ? found
          : await this.#cancelRun(found, this.#snapshot(found));

      this.#wake();

      return {
        confirmed: run.result?.outcome === "cancelled",
        run: structuredClone(run),
      };
    });
  }

  forget(target: string): Promise<void> {
    return this.#serial(async () => {
      const run = this.#find(target);
      if (run.phase === "finished")
        this.#updateFinished(run, { forgotten: true, delivered: true });
      else this.#retire(run, "forgotten");

      for (const [id, pending] of this.#pending) {
        if (pending.runId !== run.id) continue;
        this.#pending.delete(id);
        this.#queued.delete(id);
      }

      this.#queued.delete(run.id);
      this.#wake();
    });
  }

  async resume(target: string): Promise<Run> {
    const run = this.#find(target);
    if (
      run.phase !== "finished" ||
      run.result.outcome !== "lost" ||
      run.remoteHost !== undefined ||
      !run.sessionFile
    )
      throw new Error("Expected a lost local agent with saved Pi history");

    // The saved cwd already points at the prepared checkout. Only mount
    // modes need rebuilding. Never replay work or grant access to peers.
    const options = launchOptions(run);
    const mode = options.workspace?.mode;
    if (mode !== "readonly" && mode !== "overlay") delete options.workspace;

    return this.launch({
      ...options,
      cwd: run.cwd,
      model: run.model,
      thinking: run.thinking,
      persistent: true,
      piSession: { mode: "clone", source: run.sessionFile },
      ...(run.taskName && { name: run.taskName }),
    });
  }

  acknowledge(id: string): Promise<void> {
    return this.#serial(async () => {
      const pending = this.#pending.get(id);
      if (pending) {
        rmSync(join(this.root, pending.runId, `pending-${id}.json`), {
          force: true,
        });
        this.#pending.delete(id);
        this.#queued.delete(id);
        return;
      }

      const run = this.#runs.get(id);
      if (run?.phase === "finished") {
        this.#updateFinished(run, { delivered: true });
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
        (r): r is LiveRun => !r.persistent && r.phase !== "finished",
      );
      const unresolved: Run[] = [];
      for (const runs of Map.groupBy(live, destinationKey).values()) {
        const snapshot = this.#snapshot(runs[0]!);
        for (const run of runs) {
          const final = await this.#cancelRun(run, snapshot);
          if (final.phase !== "finished") unresolved.push(final);
        }
      }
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

      const directory = join(this.root, entry.name);
      const current = optionalJson(join(directory, "run.json"));
      const value =
        current === undefined
          ? optionalJson(join(directory, "run.retired.json"))
          : current;
      if (value === undefined) continue;

      const parsed = parseRun(
        value,
        this.owner,
        entry.name,
        this.#options.rexSession,
      );

      // Manually retired manifests are history only. Never replay their
      // cancellation requests or pending notifications.
      if (current === undefined) {
        const history: FinishedRun =
          parsed.phase === "finished"
            ? { ...parsed, delivered: true }
            : retireRun(parsed, "lost");
        this.#runs.set(history.id, history);
        continue;
      }

      const run: Run = {
        ...parsed,
        status: null,
        ...(delivered.has(parsed.id) && { delivered: true }),
      };
      this.#runs.set(run.id, run);
      if (run.phase === "finished" && run.forgotten) continue;

      for (const file of readdirSync(directory)) {
        if (!file.startsWith("pending-") || !file.endsWith(".json")) continue;

        const path = join(directory, file);
        const event = parseEvent(optionalJson(path), run.id);
        if (delivered.has(event.id)) rmSync(path);
        else if (event.kind === "report" || event.kind === "message")
          this.#pending.set(event.id, { runId: run.id, event });
      }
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

  async #channel<T extends LiveRun>(
    run: T,
  ): Promise<{ channel: Channel; run: T }> {
    const local = join(this.root, run.id);
    if (!run.remoteHost) return { channel: new Channel(local), run };

    let current = run;
    let directory = current.remoteDirectory;
    if (!directory) {
      const ready = await this.#readReady(current);
      if (!ready?.remoteDirectory)
        throw new Error("Remote mailbox is not ready");
      directory = ready.remoteDirectory;
      current = this.#updateLive(current, { remoteDirectory: directory });
    }

    return {
      channel: new Channel(local, {
        directory: remotePath(directory, current.id),
        rex: this.#server(current.remoteHost),
      }),
      run: current,
    };
  }

  async #verifyRemote(run: Run): Promise<void> {
    if (!run.remoteHost) return;
    const { instance, host } = await this.#identify(run.remoteHost);
    if (run.instance !== instance || run.remoteHostId !== host)
      throw new Error("Remote Rex identity changed");
  }

  async #send<T extends LiveRun>(run: T, command: Command): Promise<T> {
    if (this.#stopping || run.cancelled)
      throw new Error(`${run.name} is not available`);
    await this.#verifyRemote(run);

    const { channel, run: current } = await this.#channel(run);
    const sent = (current.sent ?? 0) + 1;
    await channel.send(sent, command);

    const active =
      command.kind === "assign" ||
      (command.kind === "message" && command.mode !== "nextTurn");
    return this.#updateLive(current, {
      sent,
      ...(active && current.phase === "interrupted" && { phase: "running" }),
      ...(active && current.activity && { activity: "working" }),
      ...(command.kind === "assign" && {
        assignment: command.id,
        queue: current.queue!.slice(1),
      }),
    });
  }

  async #exchange(run: ConnectedRun, live: boolean): Promise<ConnectedRun> {
    if (!run.persistent && !run.sharedRecord && !run.sendTo?.length) return run;

    let { channel, run: current } = await this.#channel(run);
    for await (const event of channel.events(
      current.id,
      current.received ?? 0,
    )) {
      if (this.#stopping) return current;
      switch (event.kind) {
        case "activity":
          current = this.#updateLive(current, { activity: event.state });
          break;
        case "report":
          if (current.persistent) {
            await channel.collect(event.result.outputs);
            if (
              event.result.assignment === current.assignment &&
              current.assignment
            ) {
              saveAnswer(join(this.root, current.id), event.result);
              current = this.#updateLive(current, { assignment: null });
            }
            current = this.#updateLive(current, { activity: "idle" });
            this.#notify(current, event);
            await this.#route(current, event.result, event.id);
          }
          break;
        case "note":
          if (
            current.sharedRecord &&
            (!current.policy?.record || current.policy.record === "write")
          )
            this.record.append(event.id, current.name, event.text);
          break;
        case "message":
          if (!current.sendTo?.includes(event.to)) break;
          if (event.to === "parent") this.#notify(current, event);
          else {
            const peer = this.#find(event.to);
            if (peer.phase !== "finished" && !peer.cancelled)
              await this.#send(peer, {
                kind: "message",
                id: event.id,
                from: current.name,
                text: event.text,
                mode: event.mode,
              });
          }
          break;
      }
      current = this.#updateLive(current, {
        received: (current.received ?? 0) + 1,
      });
    }

    const next = current.queue?.[0];
    if (live && next && !current.assignment && current.activity === "idle") {
      const text = taskText(join(this.root, current.id), next.id);
      current = await this.#send(current, {
        kind: "assign",
        id: next.id,
        text,
      });
    }

    if (live && current.sharedRecord && current.policy?.record !== "none") {
      const notes = this.record.read();
      const recordHead = notes.at(-1)?.id;
      if (recordHead && recordHead !== current.recordHead) {
        current = await this.#send(current, { kind: "record", notes });
        current = this.#updateLive(current, { recordHead });
      }
    }

    return current;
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
    this.#pending.set(event.id, { runId: run.id, event });
  }

  #flush(): void {
    for (const [id, { runId, event }] of this.#pending) {
      if (this.#queued.has(id)) continue;
      const run = this.#runs.get(runId);
      if (!run) continue;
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
          this.#runs.set(run.id, { ...run, status: event.state });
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

  async #identify(
    host: string | undefined,
  ): Promise<{ rex: Rex } & ServerIdentity> {
    if (host === undefined) {
      const { host: hostId, instance } = await this.#rex.identity();
      this.#localHost = hostId;
      return { rex: this.#rex, host: hostId, instance };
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
    return { rex, host: hostId, instance };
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
    const { rex, host, instance } = await this.#identify(remoteHost);
    const ownsParent =
      remoteHost === undefined && rexSession === this.#options.rexSession;
    try {
      const blocks = await rex.blocks(rexSession);
      if (ownsParent && !blocks.get(this.#options.parent)?.serverTerminal)
        throw new Error(
          "REX_BLOCK is not a local terminal in this Rex session",
        );
      return { host, instance, missing: false, blocks };
    } catch (error) {
      if (
        ownsParent ||
        (await rex.sessions()).some((entry) => entry.id === rexSession)
      )
        throw error;
      return { host, instance, missing: true };
    }
  }

  async #refresh(initial?: Snapshot): Promise<void> {
    if (this.#stopping) return;
    this.problem = undefined;

    const pending = this.#runs
      .values()
      .filter((r): r is LiveRun => r.phase !== "finished");

    for (const runs of Map.groupBy(pending, destinationKey).values()) {
      const destination = runs[0]!;
      let snapshot: Snapshot;
      try {
        snapshot =
          (!destination.remoteHost &&
          destination.rexSession === this.#options.rexSession
            ? initial
            : undefined) ?? (await this.#snapshot(destination));
      } catch (error) {
        for (const run of runs) this.#unavailable(run, error);
        continue;
      }

      let hasConnectedRun = false;
      for (const run of runs) {
        let latest: Run;
        if (run.cancelled) {
          latest = await this.#cancelRun(run, snapshot);
        } else {
          try {
            latest = (await this.#observe(run, snapshot)).run;
          } catch (error) {
            latest = this.#updateLive(this.#latestLive(run), {
              problem: detail(error),
            });
          }
        }

        if (latest.phase !== "finished" && !latest.disconnected)
          hasConnectedRun = true;
      }

      if (!snapshot.missing && hasConnectedRun) this.#subscribe(destination);
    }

    if (this.#stopping) return;

    this.#flush();
    for (const run of this.#runs.values()) this.#deliver(run);

    const connectedDestinations = new Set(
      this.#runs
        .values()
        .filter(
          (r): r is ConnectedRun => r.phase !== "finished" && !r.disconnected,
        )
        .map(destinationKey),
    );
    for (const session of this.#events.keys())
      if (!connectedDestinations.has(session)) this.#unsubscribe(session);

    const hasPendingWork =
      this.#runs.values().some((r) => r.phase !== "finished") ||
      this.#pending.keys().some((id) => !this.#queued.has(id)) ||
      this.#runs.values().some((r) => !r.delivered && !this.#queued.has(r.id));
    if (hasPendingWork)
      // Rex can exit before subscription or keep a failed terminal.
      this.#wake(reconcileIntervalMs);

    this.#options.onChange?.();
  }

  #unavailable(run: LiveRun, error: unknown): DisconnectedRun | FinishedRun {
    if (
      error instanceof InstanceChanged &&
      matchIdentity(run, error) === "instance_changed"
    )
      return this.#retire(run, "lost");

    return this.#disconnect(run, detail(error));
  }

  async #observe(
    run: LiveRun,
    snapshot: Snapshot,
    mode: ObserveMode = "reconcile",
  ): Promise<Observation> {
    const identity = matchIdentity(run, snapshot);
    if (identity === "host_changed") {
      const reason = "Rex host identity changed";
      return {
        kind: "disconnected",
        run: this.#disconnect(run, reason),
        reason,
      };
    }

    if (identity === "instance_changed")
      return { kind: "finished", run: this.#retire(run, "lost") };

    let current: ConnectedRun = run.disconnected ? this.#reconnect(run) : run;
    let { terminal, window, phase } = current;

    if (!terminal && !snapshot.missing) {
      const ready = await this.#readReady(current);
      if (ready) {
        terminal = ready.terminal;
        if (ready.remoteDirectory)
          current = this.#updateLive(current, {
            remoteDirectory: ready.remoteDirectory,
          });
        phase = "running";
      }
    } else if (phase === "starting") {
      phase = "running";
    }

    if (!terminal && !snapshot.missing)
      return { kind: "pending", run: current };

    if (
      terminal === this.#options.parent ||
      (terminal &&
        this.#runs
          .values()
          .some(
            (other) => other.id !== current.id && other.terminal === terminal,
          ))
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
    if (!snapshot.missing && !block && !current.terminal) {
      // A ready file can postdate this snapshot. Confirm on the next.
      current = this.#updateLive(current, { terminal, phase });
      this.#wake();
      return { kind: "pending", run: current };
    }

    const exit =
      block && terminal
        ? await this.#server(current.remoteHost).exited(
            current.rexSession,
            terminal,
          )
        : snapshot.missing
          ? "session closed"
          : "block closed";

    if (
      (!snapshot.missing || !current.remoteHost) &&
      !current.cancelled &&
      mode === "reconcile"
    )
      current = await this.#exchange(current, exit === null);

    if (exit === null) {
      current = this.#updateLive(current, {
        terminal,
        window,
        phase,
        problem: current.cancelled ? current.problem : null,
      });
      if (!terminal) return { kind: "pending", run: current };
      return { kind: "live", run: current, block: terminal };
    }

    // Only terminal reports require Rex to confirm exit.
    const result = await this.#collectResult(current, exit, snapshot.missing);
    this.#finishAssignment(current, result);
    const idle = isIdle(current) && result.outcome === "completed";
    const finished = this.#finish(current, {
      terminal,
      window,
      result,
      problem: null,
      ...(idle && { delivered: true }),
    });
    if (!idle) await this.#route(finished, result, finished.id);
    return { kind: "finished", run: finished };
  }

  async #collectResult(
    run: ConnectedRun,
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
      await (await this.#channel(run)).channel.collect(result.outputs);
    return result;
  }

  #finishAssignment(run: Run, result: ChildResult) {
    if (!run.assignment) return;
    result.assignment = run.assignment;
    saveAnswer(join(this.root, run.id), result);
  }

  async #cancelRun(
    run: LiveRun,
    snapshot: Snapshot | Promise<Snapshot>,
  ): Promise<Run> {
    try {
      const observed = await this.#observe(run, await snapshot, "cancel");
      switch (observed.kind) {
        case "finished":
          return observed.run;

        case "disconnected":
          return this.#disconnect(observed.run, observed.reason, {
            cancelled: true,
          });

        case "pending":
          throw new Error(
            "No confirmed block ID; Rex may still be starting the child",
          );

        case "live": {
          const cancelling = this.#updateLive(observed.run, {
            cancelled: true,
          });
          await this.#server(cancelling.remoteHost).close(
            cancelling.rexSession,
            observed.block,
          );

          const result = childResult(
            cancelling.id,
            "cancelled",
            "Cancelled by parent",
          );
          this.#finishAssignment(cancelling, result);
          return this.#finish(cancelling, { result, problem: null });
        }
      }
    } catch (error) {
      if (error instanceof InstanceChanged)
        return this.#unavailable(run, error);

      return this.#updateLive(this.#latestLive(run), {
        cancelled: true,
        problem: `Cancellation unconfirmed: ${detail(error)}`,
      });
    }
  }

  #updateLive<T extends LiveRun>(run: T, patch: LiveRunPatch<T>): T {
    const stored = this.#runs.get(run.id);
    const base =
      stored && stored.phase !== "finished" && !("status" in patch)
        ? ({ ...run, status: stored.status } as T)
        : run;

    const changed = Object.entries(patch).some(
      ([key, value]) => base[key as keyof LiveRun] !== value,
    );
    if (!changed) return base;

    const next = { ...base, ...patch } as T;
    saveRun(this.root, next);
    this.#runs.set(next.id, next);
    return next;
  }

  #disconnect(
    run: LiveRun,
    reason: string,
    extra?: { cancelled?: boolean },
  ): DisconnectedRun {
    if (
      run.disconnected &&
      run.problem === reason &&
      (extra?.cancelled === undefined || run.cancelled === extra.cancelled)
    )
      return run;

    const next: DisconnectedRun = {
      ...run,
      ...extra,
      disconnected: true,
      problem: reason,
    };
    saveRun(this.root, next);
    this.#runs.set(next.id, next);
    return next;
  }

  #reconnect(run: DisconnectedRun): ConnectedRun {
    const { disconnected: _, ...rest } = run;
    const next: ConnectedRun = { ...rest, problem: null };
    saveRun(this.root, next);
    this.#runs.set(next.id, next);
    return next;
  }

  #finish(run: LiveRun, patch: FinishPatch): FinishedRun {
    const { disconnected: _, ...rest } = run;
    const next: FinishedRun = {
      ...rest,
      ...patch,
      phase: "finished",
    };
    saveRun(this.root, next);
    this.#runs.set(next.id, next);
    return next;
  }

  #retire(run: LiveRun, outcome: RetiredOutcome): FinishedRun {
    const next = retireRun(run, outcome);
    saveRun(this.root, next);
    this.#runs.set(next.id, next);
    return next;
  }

  #updateFinished(run: FinishedRun, patch: FinishedRunPatch): FinishedRun {
    const changed = Object.entries(patch).some(
      ([key, value]) => run[key as keyof FinishedRun] !== value,
    );
    if (!changed) return run;

    const next: FinishedRun = { ...run, ...patch };
    saveRun(this.root, next);
    this.#runs.set(next.id, next);
    return next;
  }

  #latestLive(fallback: LiveRun): LiveRun {
    const stored = this.#runs.get(fallback.id);
    return stored && stored.phase !== "finished" ? stored : fallback;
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

function retireRun(run: LiveRun, outcome: RetiredOutcome): FinishedRun {
  const text =
    outcome === "lost"
      ? "Original Rex instance is gone"
      : "Supervision ended without closing the terminal";
  const result: ChildResult = {
    ...childResult(run.id, outcome, text, run.sessionFile ?? null),
    ...(run.assignment && { assignment: run.assignment }),
  };

  const { disconnected: _, ...base } = run;
  return {
    ...base,
    phase: "finished",
    result,
    status: null,
    problem: null,
    delivered: true,
    ...(outcome === "forgotten" && { forgotten: true }),
  };
}

function detail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
