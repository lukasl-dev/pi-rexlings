import assert from "node:assert/strict";
import {
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import {
  piSessionSchema,
  prepareSession,
  type PiSession,
} from "../src/sessions.ts";

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rex-sessions-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const session = SessionManager.create(root, root);
  const source = session.getSessionFile();
  assert.ok(source);

  function user(content: string) {
    return session.appendMessage({ role: "user", content, timestamp: 0 });
  }

  function branch(request: PiSession) {
    const cwd = mkdtempSync(join(root, "child-"));
    const path = prepareSession(request, cwd, cwd, source);
    const child = SessionManager.open(path, cwd);
    assert.equal(child.getCwd(), cwd);
    assert.equal(child.getHeader()?.parentSession, source);
    assert.notEqual(child.getSessionId(), session.getSessionId());
    return child;
  }

  return { root, session, source, user, branch };
}

test("the schema rejects invalid mode and source combinations", () => {
  for (const request of [
    { mode: "new", source: "current" },
    { mode: "resume", source: "current" },
    { mode: "resume", source: "/a", entryId: "id" },
    { mode: "clone", source: "relative.jsonl" },
    { mode: "clone", source: "current", entryId: "" },
    { mode: "fork", source: "current" },
  ])
    assert.equal(Value.Check(piSessionSchema, request), false);
});

test("new is lazy; resume returns the existing file, never current", (t) => {
  const { root, source, user } = fixture(t);
  const path = prepareSession({ mode: "new" }, root, root, undefined);
  assert.equal(path, join(root, "session.jsonl"));
  assert.ok(!existsSync(path));

  user("first");
  const original = readFileSync(source);
  const link = join(root, "link");
  const alias = join(root, "alias");
  symlinkSync(source, link);
  linkSync(source, alias);

  const resume = (file: string, current?: string) =>
    prepareSession({ mode: "resume", source: file }, root, root, current);
  assert.equal(resume(link), source);
  for (const file of [source, link, alias])
    assert.throws(() => resume(file, source), /current/);
  assert.deepEqual(readFileSync(source), original);
});

test("clone includes the selection; fork excludes the user entry", (t) => {
  const { session, source, user, branch } = fixture(t);
  const first = user("first");
  const other = user("other branch");
  session.branch(first);
  session.appendLabelChange(first, "checkpoint");
  const state = session.appendCustomEntry("state", { active: true });
  const last = user("active branch");
  const original = readFileSync(source);

  const clone = branch({ mode: "clone", source });
  assert.equal(clone.getEntry(other), undefined);
  assert.equal(clone.getLabel(first), "checkpoint");
  assert.equal(clone.getEntry(state)?.parentId, first);
  assert.deepEqual(clone.getEntry(last), session.getEntry(last));
  assert.deepEqual(clone.buildSessionContext(), session.buildSessionContext());

  const selected = branch({ mode: "clone", source, entryId: other });
  assert.deepEqual(selected.getEntry(other), session.getEntry(other));
  assert.equal(selected.getEntry(last), undefined);

  const fork = branch({ mode: "fork", source: "current", entryId: last });
  assert.ok(fork.getEntry(state));
  assert.equal(fork.getEntry(last), undefined);
  assert.equal(fork.getEntry(other), undefined);

  const empty = branch({ mode: "fork", source, entryId: first });
  assert.deepEqual(empty.getEntries(), []);
  assert.deepEqual(readFileSync(source), original);
});

test("current clone stops before a partially answered tool batch", (t) => {
  const { session, user, branch } = fixture(t);
  const first = user("start");
  const call = session.appendMessage({
    role: "assistant",
    api: "openai-completions",
    provider: "fixture",
    model: "test",
    stopReason: "toolUse",
    content: [
      { type: "toolCall", name: "read", id: "a", arguments: {} },
      { type: "toolCall", name: "subagent", id: "b", arguments: {} },
    ],
    timestamp: 1,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });

  const result = (toolName: string, toolCallId: string) =>
    session.appendMessage({
      role: "toolResult",
      toolName,
      toolCallId,
      content: [{ type: "text", text: "done" }],
      isError: false,
      timestamp: 2,
    });

  const partial = result("read", "a");
  session.appendCustomEntry("progress", { completed: 1 });
  const request = { mode: "clone", source: "current" } as const;
  assert.equal(branch(request).getLeafId(), first);
  for (const entryId of [call, partial])
    assert.throws(() => branch({ ...request, entryId }), /unfinished/);

  result("subagent", "b");
  assert.deepEqual(branch(request).getEntries(), session.getBranch());

  session.branch(partial);
  const later = user("continue after interruption");
  assert.equal(branch(request).getLeafId(), later);
});

test("preparation does not repair or migrate the source on disk", (t) => {
  const { root, session, source, user, branch } = fixture(t);
  const entryId = user("original");
  const legacy = [
    JSON.stringify({ ...session.getHeader(), version: 2 }),
    JSON.stringify(session.getEntry(entryId)),
  ].join("\n");
  writeFileSync(source, legacy);

  prepareSession({ mode: "resume", source }, root, root, undefined);
  const clone = branch({ mode: "clone", source });
  assert.deepEqual(clone.getEntry(entryId), session.getEntry(entryId));
  assert.equal(readFileSync(source, "utf8"), legacy);
});

test("invalid sources and entries fail without creating a child", (t) => {
  const { root, session, source, user } = fixture(t);
  const prepare = (request: PiSession) =>
    prepareSession(request, root, root, undefined);
  assert.throws(() => prepare({ mode: "clone", source: "current" }), /file/);
  assert.throws(() => prepare({ mode: "resume", source }), /ENOENT/);
  assert.throws(() => prepare({ mode: "clone", source: root }), /file/);

  user("first");
  const entryId = session.appendCustomEntry("state");
  assert.throws(() => prepare({ mode: "fork", source, entryId }), /user/);
  for (const mode of ["fork", "clone"] as const)
    assert.throws(() => prepare({ mode, source, entryId: "bad" }), /entry/);

  const cycle = { ...session.getEntry(entryId), parentId: entryId };
  writeFileSync(
    source,
    [JSON.stringify(session.getHeader()), JSON.stringify(cycle)].join("\n"),
  );
  assert.throws(() => prepare({ mode: "clone", source }), /tree/);

  for (const data of ["", "not JSON", "{}"]) {
    writeFileSync(source, data);
    assert.throws(() => prepare({ mode: "resume", source }), /header/);
    assert.equal(readFileSync(source, "utf8"), data);
  }
  assert.ok(!existsSync(join(root, "session.jsonl")));
});
