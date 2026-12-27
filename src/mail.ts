import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  atomicJson,
  optionalJson,
  parseResult,
  uuid,
  type ChildResult,
} from "./artifacts.ts";
import { object } from "./config.ts";

export const modes = ["followUp", "steer", "nextTurn"] as const;

export type Mode = (typeof modes)[number];

export type Event =
  | { kind: "report"; result: ChildResult }
  | { kind: "message"; to: string; text: string; mode: Mode }
  | { kind: "note"; text: string };

export type Envelope = Event & { id: string };

export type Command =
  | { kind: "message"; from: string; text: string; mode: Mode; id: string }
  | { kind: "permissions"; sendTo: string[] }
  | { kind: "record"; notes: readonly unknown[] };

export function counter(path: string): number {
  const value = optionalJson(path) ?? 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new Error("Invalid mailbox cursor");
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
  if (object(value) && typeof value.id === "string" && uuid.test(value.id)) {
    const { id, kind, text, to, mode } = value;
    if (kind === "report")
      return { id, kind, result: parseResult(value.result, agent) };
    if (typeof text === "string" && text.trim()) {
      if (kind === "note" && text.length <= 2048) return { id, kind, text };
      if (kind === "message" && typeof to === "string" && text.length <= 16000)
        for (const m of modes)
          if (m === mode) return { id, kind, to, text, mode: m };
    }
  }
  throw new Error("Invalid child event");
}
