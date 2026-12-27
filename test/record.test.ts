import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { SharedRecord, type Note } from "../src/record.ts";

function session(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "rexlings-record-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("the tail keeps first append order after restart and replay", (t) => {
  const root = session(t);
  const record = new SharedRecord(root);
  assert.deepEqual(record.read(), []);

  const notes: Note[] = Array.from({ length: 40 }, (_, i) => ({
    id: randomUUID(),
    author: i % 2 ? "fox" : "hare",
    text: String(i),
  }));
  for (const { id, author, text } of notes) record.append(id, author, text);

  const tail = notes.slice(-32);
  assert.deepEqual(record.read(), tail);

  const resumed = new SharedRecord(root);
  for (const { id } of notes) resumed.append(id, "owl", "retry");
  assert.deepEqual(resumed.read(), tail);

  const next = { id: randomUUID(), author: "fox", text: "39" };
  resumed.append(next.id, next.author, next.text);
  assert.deepEqual(resumed.read(), [...tail.slice(1), next]);
});

test("rejected notes leave the event ID free for a valid retry", (t) => {
  const record = new SharedRecord(session(t));
  const id = randomUUID();
  const text = "é\n\0x".repeat(512);

  assert.throws(() => record.append("bad-id", "fox", text), /ID/);
  assert.throws(() => record.append(id, "fox", text + "x"), /2048/);
  assert.deepEqual(record.read(), []);

  record.append(id, "fox", text);

  const snapshot = record.read();
  assert.deepEqual(snapshot, [{ id, author: "fox", text }]);

  snapshot[0]!.text = "local edit";
  assert.deepEqual(record.read(), [{ id, author: "fox", text }]);
});
