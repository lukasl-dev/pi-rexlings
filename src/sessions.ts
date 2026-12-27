import { readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  parseSessionEntries,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

const file = Type.String({
  pattern: "^/",
  description: "Absolute path to a local Pi session file",
});
const source = Type.Union([Type.Literal("current"), file]);
const entryId = Type.String({ minLength: 1 });
const strict = { additionalProperties: false };

export const piSessionSchema = Type.Union(
  [
    Type.Object({ mode: Type.Literal("new") }, strict),
    Type.Object({ mode: Type.Literal("resume"), source: file }, strict),
    Type.Object(
      { mode: Type.Literal("clone"), source, entryId: Type.Optional(entryId) },
      strict,
    ),
    Type.Object({ mode: Type.Literal("fork"), source, entryId }, strict),
  ],
  {
    description:
      "Local Pi history. Resume appends to a file. Clone copies through an " +
      "entry (default: latest complete point). Fork stops before a user entry.",
  },
);

export type PiSession = Static<typeof piSessionSchema>;

export function prepareSession(
  request: PiSession,
  directory: string,
  cwd: string,
  current: string | undefined,
): string {
  if (!Value.Check(piSessionSchema, request))
    throw new Error("Invalid Pi session selection; use an absolute file path");

  const destination = join(directory, "session.jsonl");
  if (request.mode === "new") return destination;

  const path = request.source === "current" ? current : request.source;
  if (!path) throw new Error("The current Pi session has no file");

  const parentSession = realpathSync(path);
  const info = statSync(parentSession, { bigint: true });
  if (!info.isFile()) throw new Error("Expected a Pi session file");

  if (request.mode === "resume" && current) {
    const live = statSync(current, { bigint: true, throwIfNoEntry: false });
    if (live && info.dev === live.dev && info.ino === live.ino)
      throw new Error("Cannot resume the current Pi session");
  }

  // SessionManager.open can migrate or repair the source file in place.
  const entries = parseSessionEntries(readFileSync(parentSession, "utf8"));
  const header = entries[0];
  if (header?.type !== "session" || typeof header.id !== "string" || !header.id)
    throw new Error("Invalid Pi session header");

  const session = SessionManager.inMemory(cwd, undefined, entries);

  // Pi walks parent links without checking for cycles.
  const seen = new Set<string>();
  for (const entry of session.getEntries()) {
    if (
      typeof entry.id !== "string" ||
      !entry.id ||
      seen.has(entry.id) ||
      (entry.parentId !== null && !seen.has(entry.parentId))
    )
      throw new Error("Invalid Pi session tree");
    seen.add(entry.id);
  }

  if (request.mode === "resume") return parentSession;

  const id = request.entryId ?? session.getLeafId();
  const selected = id ? session.getEntry(id) : undefined;
  if (!selected) throw new Error("Pi session entry not found: " + id);

  let leaf: string | null = selected.id;
  if (request.mode === "fork") {
    if (selected.type !== "message" || selected.message.role !== "user")
      throw new Error("Fork requires a user message entry");
    leaf = selected.parentId;
  }

  if (leaf !== null) {
    const complete = completePrefix(session, leaf);
    if (complete !== leaf && request.entryId !== undefined)
      throw new Error("Selected entry leaves an unfinished tool call");
    leaf = complete;
  }

  if (leaf === null) session.newSession();
  else session.createBranchedSession(leaf);

  // Even a fork before the first message needs a header for --session.
  const child = { ...session.getHeader(), parentSession };
  const lines = [child, ...session.getEntries()].map((e) => JSON.stringify(e));
  writeFileSync(destination, lines.join("\n") + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  return destination;
}

function completePrefix(session: SessionManager, leaf: string): string | null {
  // A new turn closes prior tool batches in Pi. Only the last batch can
  // still be running, with some parallel results already on disk.
  const results = new Set<string>();
  for (const entry of session.getBranch(leaf).reverse()) {
    if (entry.type !== "message") continue;

    const { message } = entry;
    if (message.role === "user") break;
    if (message.role === "toolResult") results.add(message.toolCallId);
    if (message.role === "assistant") {
      for (const block of message.content)
        if (block.type === "toolCall" && !results.has(block.id))
          return entry.parentId;
      break;
    }
  }
  return leaf;
}
