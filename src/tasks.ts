import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  atomicJson,
  optionalJson,
  uuid,
  type ChildResult,
  type PendingTask,
  type Run,
} from "./artifacts.ts";
import { object } from "./config.ts";
import { messageLimit } from "./mail.ts";

// Only the ordered IDs belong in run.json. An agent's history and task
// bodies can grow independently of the bounded supervision manifest.
export function enqueue(
  directory: string,
  run: Run,
  text: string,
  priority: number,
): { id: string; queue: PendingTask[] } {
  if (!run.persistent || run.phase === "finished" || run.cancelled)
    throw new Error("Assignments require a live persistent agent");
  if (run.activity === undefined)
    throw new Error("This agent predates task queues; use rex_message");
  if (
    !text.trim() ||
    text.length > messageLimit ||
    !Number.isSafeInteger(priority)
  )
    throw new Error("Invalid assignment");

  const queue = [...(run.queue ?? [])];
  if (queue.length >= 128) throw new Error("Assignment queue full");

  const id = randomUUID();
  atomicJson(join(directory, `task-${id}.json`), {
    text,
    priority,
    created: Date.now(),
  });
  queue.push({ id, priority });
  queue.sort((a, b) => b.priority - a.priority);
  return { id, queue };
}

export function taskText(directory: string, id: string): string {
  if (!uuid.test(id)) throw new Error("Invalid assignment ID");
  const value = optionalJson(join(directory, `task-${id}.json`));
  if (!object(value) || typeof value.text !== "string")
    throw new Error("Missing assignment");
  return value.text;
}

export function saveAnswer(directory: string, result: ChildResult): void {
  if (!result.assignment) return;
  atomicJson(join(directory, `answer-${result.assignment}.json`), result);
}

export function taskStatus(directory: string, run: Run, id: string) {
  if (!uuid.test(id)) throw new Error("Invalid assignment ID");
  const task = optionalJson(join(directory, `task-${id}.json`));
  if (!object(task)) throw new Error("Unknown assignment");

  const result = optionalJson(join(directory, `answer-${id}.json`));
  if (object(result)) return { id, task, phase: result.outcome, result };
  if (run.phase === "finished") return { id, task, phase: "cancelled" };
  const phase = run.assignment === id ? (run.activity ?? run.phase) : "queued";
  return { id, task, phase };
}
