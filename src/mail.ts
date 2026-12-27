import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  atomicJson,
  isCount,
  isStringArray,
  messageType,
  optionalJson,
  parseResult,
  uuid,
  type ChildResult,
} from "./artifacts.ts";
import { object } from "./config.ts";

export const modes = ["followUp", "steer", "nextTurn"] as const;
export const messageLimit = 16_000;
export const noteLimit = 2_048;

export type Mode = (typeof modes)[number];

export interface Note {
  id: string;
  author: string;
  text: string;
}

export type Event =
  | { kind: "activity"; state: "idle" | "working" }
  | { kind: "report"; result: ChildResult }
  | { kind: "message"; to: string; text: string; mode: Mode }
  | { kind: "note"; text: string };

export type Envelope = Event & { id: string };

export type Command =
  | { kind: "assign"; id: string; text: string }
  | { kind: "message"; from: string; text: string; mode: Mode; id: string }
  | { kind: "permissions"; sendTo: string[] }
  | { kind: "record"; notes: readonly Note[] };

function isMode(value: unknown): value is Mode {
  return modes.some((mode) => mode === value);
}

export function isNote(value: unknown): value is Note {
  return (
    object(value) &&
    typeof value.id === "string" &&
    uuid.test(value.id) &&
    typeof value.author === "string" &&
    typeof value.text === "string" &&
    value.text.length <= noteLimit
  );
}

export function agentMessage(msg: {
  from: string;
  text: string;
  id: string;
  mode: Mode;
}) {
  return [
    {
      customType: messageType,
      display: true as const,
      content: `Agent message from ${msg.from}:\n${msg.text}`,
      details: { id: msg.id },
    },
    { deliverAs: msg.mode, triggerTurn: msg.mode !== "nextTurn" },
  ] as const;
}

export function counter(path: string): number {
  const value = optionalJson(path) ?? 0;
  if (!isCount(value)) throw new Error("Invalid mailbox cursor");
  return value;
}

// Only the child appends. Publish the high-water mark last so a reader
// never has to guess whether a missing remote file means EOF or failure.
export function outbox(directory: string) {
  const head = join(directory, "head.json");
  let count = counter(head);
  while (existsSync(join(directory, `out-${count + 1}.json`))) count++;
  atomicJson(head, count);

  return (event: Event) => {
    const path = join(directory, `out-${count + 1}.json`);
    atomicJson(path, { ...event, id: randomUUID() } satisfies Envelope);
    atomicJson(head, ++count);
  };
}

export function parseEvent(value: unknown, agent: string): Envelope {
  if (!object(value) || typeof value.id !== "string" || !uuid.test(value.id))
    throw new Error("Invalid child event");
  const { id, kind, text, to, mode } = value;
  if (
    kind === "activity" &&
    (value.state === "idle" || value.state === "working")
  )
    return { id, kind, state: value.state };
  if (kind === "report")
    return { id, kind, result: parseResult(value.result, agent) };
  if (typeof text === "string" && text.trim()) {
    if (kind === "note" && text.length <= noteLimit) return { id, kind, text };
    if (
      kind === "message" &&
      typeof to === "string" &&
      text.length <= messageLimit &&
      isMode(mode)
    )
      return { id, kind, to, text, mode };
  }
  throw new Error("Invalid child event");
}

export function parseCommand(value: unknown): Command {
  if (!object(value)) throw new Error("Invalid Rexlings command");
  const { kind, id, from, text, mode, sendTo, notes } = value;
  if (
    kind === "assign" &&
    typeof id === "string" &&
    uuid.test(id) &&
    typeof text === "string" &&
    text.trim() &&
    text.length <= messageLimit
  )
    return { kind, id, text };
  if (kind === "permissions" && isStringArray(sendTo)) return { kind, sendTo };
  if (kind === "record" && Array.isArray(notes) && notes.every(isNote))
    return { kind, notes };
  if (
    kind === "message" &&
    typeof id === "string" &&
    typeof from === "string" &&
    typeof text === "string" &&
    isMode(mode)
  )
    return { kind, id, from, text, mode };
  throw new Error("Invalid Rexlings command");
}
