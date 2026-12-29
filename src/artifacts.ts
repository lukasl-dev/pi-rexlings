import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { object } from "./config.ts";
import { validOptions, type Options } from "./options.ts";

const retiredOutcomes = ["lost", "forgotten"] as const;

export type RetiredOutcome = (typeof retiredOutcomes)[number];

const outcomes = [
  "completed",
  "failed",
  "cancelled",
  "help",
  ...retiredOutcomes,
] as const;

export type Outcome = (typeof outcomes)[number];

export const reportType = "rexlings_result";
export const messageType = "rexlings_message";
export const previewLimit = 12_000;
export const artifactLimit = 1024 * 1024;

export const thinkingLevels = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type Thinking = (typeof thinkingLevels)[number];

export interface ChildResult {
  version: 1;
  id: string;
  outcome: Outcome;
  text: string;
  session: string | null;
  outputs?: string[];
  assignment?: string;
  data?: unknown;
}

const livePhases = ["starting", "running", "interrupted", "uncertain"] as const;

export type LivePhase = (typeof livePhases)[number];

const activities = ["starting", "working", "idle"] as const;

export type Activity = (typeof activities)[number];

export const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface PendingTask {
  id: string;
  priority: number;
}

interface Agent extends Options {
  version: 1;
  id: string;
  owner: string;
  name: string;
  taskName: string;
  cwd: string;
  model: string;
  thinking: Thinking;
  created: number;

  instance: string;
  localHostId?: string;
  rexSession: string;
  remoteHost?: string;
  remoteHostId?: string;
  runtime?: string;
  remoteDirectory?: string;

  activity?: Activity;
  assignment?: string | null;
  queue?: PendingTask[];
  persistent?: boolean;
  sharedRecord?: boolean;
  sendTo?: string[];
  sessionFile?: string;
  received?: number;
  sent?: number;
  recordHead?: string;

  window: string | null;
  terminal: string | null;
  cancelled: boolean;
  delivered: boolean;
  status: string | null;
  problem: string | null;
}

export type ConnectedRun = Agent & {
  phase: LivePhase;
  disconnected?: never;
  forgotten?: never;
  result: null;
};

export type DisconnectedRun = Agent & {
  phase: LivePhase;
  disconnected: true;
  problem: string;
  forgotten?: never;
  result: null;
};

export type LiveRun = ConnectedRun | DisconnectedRun;

export type FinishedRun = Agent & {
  phase: "finished";
  disconnected?: never;
  forgotten?: boolean;
  result: ChildResult;
};

export type Run = LiveRun | FinishedRun;

export function rexId(
  value: unknown,
  kind: "session" | "window" | "block" | "client",
): value is string {
  return (
    typeof value === "string" &&
    value.startsWith(`${kind}:`) &&
    uuid.test(value.slice(kind.length + 1))
  );
}

export function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

export function childResult(
  id: string,
  outcome: Outcome,
  text: string,
  session: string | null = null,
  outputs?: readonly string[],
): ChildResult {
  return {
    version: 1,
    id,
    outcome,
    text,
    session,
    ...(outputs?.length && { outputs: [...outputs] }),
  };
}

export function privateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = statSync(path);
  if (
    (process.getuid && info.uid !== process.getuid()) ||
    (info.mode & 0o077) !== 0
  )
    throw new Error(
      `Agent state directory must be owned by you and private (0700): ${path}`,
    );
}

export function atomicJson(path: string, value: unknown): void {
  const temporary = join(dirname(path), `.write-${randomUUID()}`);
  writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", {
    mode: 0o600,
    flag: "wx",
  });
  renameSync(temporary, path);
}

export function optionalJson(path: string): unknown {
  try {
    if (statSync(path).size > artifactLimit)
      throw new Error(`Agent artifact exceeds 1 MiB: ${path}`);
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (error) {
    if (object(error) && error.code === "ENOENT") return undefined;
    throw error;
  }
}

export function parseResult(value: unknown, id: string): ChildResult {
  const valid =
    object(value) &&
    value.version === 1 &&
    value.id === id &&
    outcomes.some((outcome) => outcome === value.outcome) &&
    typeof value.text === "string" &&
    (value.assignment === undefined ||
      (typeof value.assignment === "string" && uuid.test(value.assignment))) &&
    (value.session === null || typeof value.session === "string") &&
    (value.outputs === undefined ||
      (isStringArray(value.outputs) &&
        value.outputs.every((batch) => uuid.test(batch))));
  if (!valid) throw new Error(`Invalid result artifact for run ${id}`);
  return value as unknown as ChildResult;
}

export function parseRun(
  value: unknown,
  owner: string,
  id: string,
  parentSession: string,
): Run {
  if (!object(value)) throw new Error(`Invalid run manifest: ${id}`);

  const validIdentity =
    value.version === 1 &&
    value.owner === owner &&
    value.id === id &&
    [value.name, value.taskName, value.cwd, value.model, value.instance].every(
      (v) => typeof v === "string",
    ) &&
    thinkingLevels.some((level) => level === value.thinking) &&
    typeof value.created === "number";

  const validDestination =
    (value.rexSession === undefined || rexId(value.rexSession, "session")) &&
    (value.localHostId === undefined ||
      (typeof value.localHostId === "string" &&
        value.localHostId.length > 0 &&
        value.remoteHost === undefined)) &&
    (value.remoteHost === undefined ||
      (typeof value.remoteHost === "string" &&
        value.remoteHost.length > 0 &&
        !/[\x00-\x1f\x7f]/.test(value.remoteHost) &&
        rexId(value.rexSession, "session"))) &&
    (value.remoteHostId === undefined ||
      (typeof value.remoteHostId === "string" &&
        value.remoteHostId.length > 0 &&
        value.remoteHost !== undefined)) &&
    (value.runtime === undefined ||
      (typeof value.runtime === "string" &&
        /^[a-f0-9]{64}$/.test(value.runtime)));

  const validPersistence =
    [value.remoteDirectory, value.sessionFile, value.recordHead].every(
      (v) => v === undefined || typeof v === "string",
    ) &&
    validOptions(value) &&
    (value.activity === undefined ||
      activities.some((a) => a === value.activity)) &&
    (value.assignment == null ||
      (typeof value.assignment === "string" && uuid.test(value.assignment))) &&
    (value.queue === undefined ||
      (Array.isArray(value.queue) &&
        value.queue.every(
          (q) =>
            object(q) &&
            typeof q.id === "string" &&
            uuid.test(q.id) &&
            Number.isSafeInteger(q.priority),
        ))) &&
    [value.persistent, value.sharedRecord].every(
      (v) => v === undefined || typeof v === "boolean",
    ) &&
    [value.received, value.sent].every((v) => v === undefined || isCount(v)) &&
    (value.sendTo === undefined || isStringArray(value.sendTo));

  const validState =
    (value.window === null || rexId(value.window, "window")) &&
    (value.terminal === null || rexId(value.terminal, "block")) &&
    typeof value.cancelled === "boolean" &&
    typeof value.delivered === "boolean" &&
    (value.phase === "finished" ||
      value.phase === "finalizing" ||
      livePhases.some((phase) => phase === value.phase)) &&
    (value.status === null || typeof value.status === "string") &&
    (value.problem === null || typeof value.problem === "string") &&
    (value.disconnected === undefined ||
      typeof value.disconnected === "boolean") &&
    (value.forgotten === undefined || typeof value.forgotten === "boolean") &&
    (!value.forgotten || value.phase === "finished") &&
    (!value.disconnected ||
      (value.phase !== "finished" && typeof value.problem === "string"));

  if (!validIdentity || !validDestination || !validPersistence || !validState)
    throw new Error(`Invalid run manifest: ${id}`);

  if (value.result !== null) parseResult(value.result, id);

  const rexSession = rexId(value.rexSession, "session")
    ? value.rexSession
    : parentSession;

  if (value.phase === "finished") {
    if (value.result === null)
      throw new Error(`Finished run has no result: ${id}`);
    const { disconnected: _, ...rest } = value;
    return { ...rest, rexSession } as unknown as FinishedRun;
  }

  // Legacy finalizing runs published before Rex confirmed exit.
  const { forgotten: _, ...rest } = value;
  const phase = value.phase === "finalizing" ? "running" : value.phase;
  if (value.disconnected) {
    return {
      ...rest,
      rexSession,
      phase,
      disconnected: true,
      result: null,
    } as unknown as DisconnectedRun;
  }

  const { disconnected: __, ...connected } = rest;
  return {
    ...connected,
    rexSession,
    phase,
    result: null,
  } as unknown as ConnectedRun;
}

export function saveRun(root: string, run: Run): void {
  atomicJson(join(root, run.id, "run.json"), run);
}
