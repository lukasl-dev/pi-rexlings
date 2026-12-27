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

const reportLimit = 160_000;

type ChildState =
  | { kind: "idle" }
  | { kind: "working"; last: AssistantMessage | undefined }
  | { kind: "reported" };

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

  const savedPolicy = optionalJson(policy);
  let sendTo = isStringArray(savedPolicy) ? savedPolicy : (task.sendTo ?? []);
  let received = counter(cursor);
  let active: SessionHandle | undefined;
  let state: ChildState = existsSync(report)
    ? { kind: "reported" }
    : { kind: "idle" };
  const outputs: string[] = [];

  function publish(
    outcome: Outcome,
    text: string,
    session: string | undefined,
  ): void {
    if (state.kind !== "working") return;
    const body =
      text.length > reportLimit
        ? text.slice(0, reportLimit) + "\n[Truncated; see Pi session]"
        : text;
    const result = childResult(id, outcome, body, session ?? null, outputs);
    if (task.persistent) post({ kind: "report", result });
    else atomicJson(report, result);
    outputs.length = 0;
    state = { kind: "reported" };
  }

  function receive(): void {
    for (;;) {
      const raw = optionalJson(join(directory, `in-${received + 1}.json`));
      if (raw === undefined) return;
      const command = parseCommand(raw);
      switch (command.kind) {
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
    const timer = setInterval(() => {
      try {
        receive();
      } catch (error) {
        clearInterval(timer);
        ctx.ui.notify(`Rexlings inbox: ${error}`, "error");
      }
    }, 300).unref();
    active = { timer, ...(release && { release }) };
  });

  pi.on("agent_start", () => {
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
      event.reason !== "quit" ||
      (state.kind === "reported" && !task.persistent)
    )
      return;
    atomicJson(
      report,
      childResult(
        id,
        task.persistent && state.kind !== "working" ? "completed" : "failed",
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

  if (task.sharedRecord)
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
