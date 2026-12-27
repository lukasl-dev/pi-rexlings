import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import {
  atomicJson,
  optionalJson,
  uuid,
  type ChildResult,
} from "./artifacts.ts";
import { claimSession } from "./ownership.ts";
import { agentDirectory } from "./config.ts";
import { snapshot } from "./outputs.ts";
import { counter, outbox, modes, type Command } from "./mail.ts";
import { parseTask, terminalLocation } from "./launch.ts";

export function completion(
  message: AssistantMessage | undefined,
): Pick<ChildResult, "outcome" | "text"> {
  if (!message)
    return {
      outcome: "failed",
      text: "Pi settled without an assistant response",
    };
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    return {
      outcome: "failed",
      text: message.errorMessage || `Pi stopped: ${message.stopReason}`,
    };
  }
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
  const { rexSession, terminal } = terminalLocation();
  const report = join(directory, "result.json");
  const task = parseTask(optionalJson(join(directory, "task.json")));
  const post = outbox(directory);
  const cursor = join(directory, "cursor.json");
  const policy = join(directory, "send-to.json");
  const record = join(directory, "record.json");
  let received = counter(cursor);
  let sendTo =
    (optionalJson(policy) as string[] | undefined) ?? task.sendTo ?? [];
  let release: (() => void) | undefined;
  let timer: NodeJS.Timeout | undefined;
  let last: AssistantMessage | undefined;
  let phase: "idle" | "working" | "reported" = existsSync(report)
    ? "reported"
    : "idle";
  const outputs: string[] = [];

  function publish(
    outcome: ChildResult["outcome"],
    text: string,
    session: string | undefined,
  ): void {
    if (phase !== "working") return;
    const result: ChildResult = {
      version: 1,
      id,
      outcome,
      session: session ?? null,
      text:
        text.length > 160000
          ? text.slice(0, 160000) + "\n[Truncated; see Pi session]"
          : text,
      ...(outputs.length && { outputs: [...outputs] }),
    };
    if (task.persistent) post({ kind: "report", result });
    else atomicJson(report, result);
    outputs.length = 0;
    phase = "reported";
  }

  function receive() {
    for (;;) {
      const path = join(directory, `in-${received + 1}.json`);
      if (!existsSync(path)) return;
      const command = optionalJson(path) as Command;
      switch (command.kind) {
        case "permissions":
          sendTo = command.sendTo;
          atomicJson(policy, sendTo);
          break;
        case "record":
          atomicJson(record, command.notes);
          break;
        case "message":
          pi.sendMessage(
            {
              customType: "rexlings_message",
              display: true,
              content: `Agent message from ${command.from}:\n${command.text}`,
              details: { id: command.id },
            },
            {
              deliverAs: command.mode,
              triggerTurn: command.mode !== "nextTurn",
            },
          );
          break;
        default:
          throw new Error("Invalid Rexlings command");
      }
      atomicJson(cursor, ++received);
    }
  }

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui")
      throw new Error("Delegated Pi must be interactive, not print/RPC mode");
    try {
      release = claimSession(
        agentDirectory(),
        ctx.sessionManager.getSessionId(),
      );
    } catch (error) {
      atomicJson(report, {
        version: 1,
        id,
        outcome: "failed",
        session: null,
        text: String(error),
      } satisfies ChildResult);
      ctx.shutdown();
      return;
    }
    atomicJson(join(directory, "ready.json"), {
      id,
      rexSession,
      terminal,
      directory,
    });
    timer = setInterval(() => {
      try {
        receive();
      } catch (error) {
        clearInterval(timer);
        ctx.ui.notify(`Rexlings inbox: ${error}`, "error");
      }
    }, 300).unref();
  });
  pi.on("agent_start", () => {
    if (task.persistent || phase !== "reported") phase = "working";
    last = undefined;
  });
  pi.on("message_end", (event) => {
    if (event.message.role === "assistant") last = event.message;
  });
  pi.on("agent_settled", (event, ctx) => {
    if (phase !== "working") return;
    if (event.aborted || last?.stopReason === "aborted") {
      phase = "idle";
      return;
    }
    const result = completion(last);
    publish(result.outcome, result.text, ctx.sessionManager.getSessionFile());
    if (!task.persistent) ctx.shutdown();
  });
  pi.on("session_shutdown", (event, ctx) => {
    clearInterval(timer);
    if (!release) return;
    release();
    if (event.reason !== "quit" || (phase === "reported" && !task.persistent))
      return;
    atomicJson(report, {
      version: 1,
      id,
      session: ctx.sessionManager.getSessionFile() ?? null,
      outcome: task.persistent && phase !== "working" ? "completed" : "failed",
      text: task.persistent
        ? "Persistent agent closed"
        : "Child Pi exited before publishing a settled result",
    } satisfies ChildResult);
  });
  pi.on("session_before_switch", () => ({ cancel: true }));
  pi.on("session_before_fork", () => ({ cancel: true }));
  pi.on("session_before_tree", () => ({ cancel: true }));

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
      message: Type.Optional(Type.String({ minLength: 1, maxLength: 16000 })),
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
        append: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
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
      message: Type.String({ minLength: 1, maxLength: 16_000 }),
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
