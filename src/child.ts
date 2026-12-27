import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  atomicJson,
  childResult,
  isStringArray,
  optionalJson,
  rexId,
  uuid,
  type ChildResult,
  type Outcome,
} from "./artifacts.ts";
import { agentDirectory } from "./config.ts";
import { parseTask, terminalLocation } from "./launch.ts";
import {
  agentMessage,
  counter,
  messageLimit,
  modes,
  noteLimit,
  outbox,
  parseCommand,
} from "./mail.ts";
import { snapshot } from "./outputs.ts";
import { claimSession } from "./ownership.ts";
import { watchUsage } from "./usage.ts";
import { installPolicy } from "./policy.ts";
import { installWorkload } from "./workload.ts";

const reportLimit = 160_000;

type ChildState =
  | { kind: "idle" }
  | { kind: "working"; last: AssistantMessage | undefined }
  | { kind: "reported" }
  | { kind: "stopped" };

interface SessionHandle {
  timer: NodeJS.Timeout;
  release?: () => void;
}

export function completion(
  message: AssistantMessage | undefined,
): Pick<ChildResult, "outcome" | "text"> {
  if (!message)
    return {
      outcome: "failed",
      text: "Pi settled without an assistant response",
    };
  if (message.stopReason === "error" || message.stopReason === "aborted")
    return {
      outcome: "failed",
      text: message.errorMessage || `Pi stopped: ${message.stopReason}`,
    };
  return {
    outcome: "completed",
    text: message.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n"),
  };
}

export default function child(pi: ExtensionAPI): void {
  const directory = process.env.PI_REXLINGS_RUN_DIR ?? "";
  const id = basename(directory);
  if (!isAbsolute(directory) || !uuid.test(id))
    throw new Error("Child bridge requires its run directory");

  const task = parseTask(optionalJson(join(directory, "task.json")));
  const microvm = task.execution?.backend === "microvm";
  // Host Unix sockets are not usable from a guest kernel. The parent
  // checks this address against the session and block returned by Rex.
  const { rexSession, terminal } = microvm
    ? { rexSession: task.rexSession, terminal: process.env.REX_BLOCK }
    : terminalLocation();
  if (!rexId(terminal, "block")) throw new Error("Missing Rex terminal");

  const post = outbox(directory);
  const report = join(directory, "result.json");
  const cursor = join(directory, "cursor.json");
  const policy = join(directory, "send-to.json");
  const record = join(directory, "record.json");
  const assignmentPath = join(directory, "assignment.json");

  const savedPolicy = optionalJson(policy);
  let sendTo = isStringArray(savedPolicy) ? savedPolicy : (task.sendTo ?? []);
  let received = counter(cursor);
  let active: SessionHandle | undefined;
  let state: ChildState = existsSync(report)
    ? { kind: "reported" }
    : { kind: "idle" };
  const outputs: string[] = [];

  const savedAssignment = optionalJson(assignmentPath);
  if (
    savedAssignment != null &&
    (typeof savedAssignment !== "string" || !uuid.test(savedAssignment))
  )
    throw new Error("Invalid assignment ID");
  let assignment =
    savedAssignment === undefined
      ? task.assignment
      : (savedAssignment ?? undefined);

  const submitted = installPolicy(pi, task.policy, task.resultSpec);
  if (
    task.execution?.backend === "bubblewrap" &&
    task.execution.scope === "workload"
  )
    installWorkload(pi, task.execution);

  watchUsage(pi, directory, task.budget, (reason) => {
    state = { kind: "stopped" };
    const failure = childResult(id, "failed", reason);
    if (assignment) failure.assignment = assignment;
    atomicJson(report, failure);
  });

  function publish(
    outcome: Outcome,
    text: string,
    session: string | undefined,
  ): void {
    if (state.kind !== "working") return;
    const data = submitted();
    if (task.resultSpec && outcome === "completed" && data === undefined) {
      outcome = "failed";
      text = "Child finished without submitting the requested result";
    }
    const body =
      text.length > reportLimit
        ? text.slice(0, reportLimit) + "\n[Truncated; see Pi session]"
        : text;
    const result = childResult(id, outcome, body, session ?? null, outputs);
    if (assignment) result.assignment = assignment;
    if (data !== undefined) result.data = data;
    if (task.persistent) {
      post({ kind: "report", result });
      atomicJson(assignmentPath, null);
    } else atomicJson(report, result);
    assignment = undefined;
    outputs.length = 0;
    state = { kind: "reported" };
  }

  function receive(idle: () => boolean): void {
    for (;;) {
      const raw = optionalJson(join(directory, `in-${received + 1}.json`));
      if (raw === undefined) return;
      const command = parseCommand(raw);
      switch (command.kind) {
        case "assign":
          if (!task.persistent) throw new Error("Not a persistent agent");
          if (assignment || state.kind === "working" || !idle()) return;
          assignment = command.id;
          atomicJson(assignmentPath, assignment);
          pi.sendMessage(
            ...agentMessage({ ...command, from: "parent", mode: "followUp" }),
          );
          atomicJson(cursor, ++received);
          return;
        case "permissions":
          sendTo = command.sendTo;
          atomicJson(policy, sendTo);
          break;
        case "record":
          atomicJson(record, command.notes);
          break;
        case "message":
          pi.sendMessage(...agentMessage(command));
          break;
      }
      atomicJson(cursor, ++received);
    }
  }

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui")
      throw new Error("Delegated Pi must be interactive, not print/RPC mode");

    let release: (() => void) | undefined;
    try {
      const session = ctx.sessionManager.getSessionId();
      if (microvm) {
        if (session !== process.env.PI_REXLINGS_VM_SESSION)
          throw new Error("Pi session differs from locked microVM session");
      } else {
        release = claimSession(agentDirectory(), session);
      }
    } catch (error) {
      atomicJson(report, childResult(id, "failed", String(error)));
      ctx.shutdown();
      return;
    }

    atomicJson(join(directory, "ready.json"), {
      id,
      rexSession,
      terminal,
      directory,
    });
    if (task.persistent && !assignment)
      post({ kind: "activity", state: "idle" });
    const timer = setInterval(() => {
      try {
        if (state.kind !== "stopped") receive(() => ctx.isIdle());
      } catch (error) {
        clearInterval(timer);
        ctx.ui.notify(`Rexlings inbox: ${error}`, "error");
      }
    }, 300).unref();
    active = { timer, ...(release && { release }) };
  });

  pi.on("agent_start", () => {
    if (state.kind === "stopped") return;
    if (task.persistent) post({ kind: "activity", state: "working" });
    if (task.persistent || state.kind !== "reported")
      state = { kind: "working", last: undefined };
  });
  pi.on("message_end", (event) => {
    if (state.kind === "working" && event.message.role === "assistant")
      state.last = event.message;
  });
  pi.on("agent_settled", (event, ctx) => {
    if (state.kind !== "working") return;
    if (event.aborted || state.last?.stopReason === "aborted") {
      if (task.persistent) {
        if (assignment)
          publish(
            "cancelled",
            "Task interrupted",
            ctx.sessionManager.getSessionFile(),
          );
        post({ kind: "activity", state: "idle" });
      }
      outputs.length = 0;
      state = { kind: "idle" };
      return;
    }
    const result = completion(state.last);
    publish(result.outcome, result.text, ctx.sessionManager.getSessionFile());
    if (!task.persistent) ctx.shutdown();
  });

  pi.on("session_shutdown", (event, ctx) => {
    if (!active) return;
    clearInterval(active.timer);
    active.release?.();
    active = undefined;

    if (
      state.kind === "stopped" ||
      event.reason !== "quit" ||
      (state.kind === "reported" && !task.persistent)
    )
      return;
    atomicJson(
      report,
      childResult(
        id,
        task.persistent && !assignment && state.kind !== "working"
          ? "completed"
          : "failed",
        task.persistent
          ? "Persistent agent closed"
          : "Child Pi exited before publishing a settled result",
        ctx.sessionManager.getSessionFile() ?? null,
      ),
    );
  });

  const block = () => ({ cancel: true });
  pi.on("session_before_switch", block);
  pi.on("session_before_fork", block);
  pi.on("session_before_tree", block);

  if (task.policy?.publish !== false)
    pi.registerTool({
      name: "rex_publish",
      label: "Publish artefacts",
      description: "Snapshot files or directories for the next task report.",
      parameters: Type.Object({
        paths: Type.Array(Type.String({ minLength: 1 }), {
          minItems: 1,
          maxItems: 64,
        }),
      }),
      async execute(_id, { paths }) {
        const batch = randomUUID();
        const names = await snapshot(directory, batch, paths);
        outputs.push(batch);
        return reply({ batch, names });
      },
    });

  pi.registerTool({
    name: "rex_message",
    label: "Message agent",
    description: "Queue a message. Omit both fields to list allowed targets.",
    parameters: Type.Object({
      to: Type.Optional(Type.String()),
      message: Type.Optional(
        Type.String({ minLength: 1, maxLength: messageLimit }),
      ),
      mode: Type.Optional(Type.Union(modes.map((m) => Type.Literal(m)))),
    }),
    async execute(_id, { to, message, mode }) {
      if (!to && !message) return reply({ sendTo });
      if (!to || !sendTo.includes(to)) throw new Error("Not permitted");
      if (!message?.trim()) throw new Error("Empty message");
      post({ kind: "message", to, text: message, mode: mode ?? "followUp" });
      return reply({ queued: true });
    },
  });

  if (task.sharedRecord && task.policy?.record !== "none")
    pi.registerTool({
      name: "rex_record",
      label: "Shared record",
      description: "Read recent shared notes or queue one append.",
      parameters: Type.Object({
        append: Type.Optional(
          Type.String({ minLength: 1, maxLength: noteLimit }),
        ),
      }),
      async execute(_id, { append }) {
        if (append === undefined) return reply(optionalJson(record) ?? []);
        if (task.policy?.record === "read") throw new Error("Read-only record");
        if (!append.trim()) throw new Error("Empty note");
        post({ kind: "note", text: append });
        return reply({ queued: true });
      },
    });

  pi.registerTool({
    name: "caller_ping",
    label: "Ask parent",
    description: "Report a blocker to your parent and end this task.",
    parameters: Type.Object({
      message: Type.String({ minLength: 1, maxLength: messageLimit }),
    }),
    async execute(_id, args, _signal, _update, ctx) {
      publish("help", args.message, ctx.sessionManager.getSessionFile());
      if (!task.persistent) ctx.shutdown();
      return {
        content: [
          { type: "text", text: "Help request recorded for the parent." },
        ],
        details: undefined,
        terminate: true,
      };
    },
  });
}

function reply(details: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(details) }],
    details,
  };
}
