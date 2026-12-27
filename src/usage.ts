import { createHash } from "node:crypto";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { atomicJson, isCount, optionalJson } from "./artifacts.ts";
import { object } from "./config.ts";

const limits = [
  "durationSeconds",
  "turns",
  "toolCalls",
  "costUsd",
  "idleSeconds",
] as const;

export interface Budget {
  durationSeconds?: number;
  turns?: number;
  toolCalls?: number;
  costUsd?: number;
  idleSeconds?: number;
}

const counters = {
  durationMs: 0,
  idleMs: 0,
  turns: 0,
  toolCalls: 0,
  toolErrors: 0,
  consecutiveErrors: 0,
  repeatedToolCalls: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  totalTokens: 0,
  peakRssBytes: 0,
};

export type Usage = typeof counters & {
  toolDurationMs: number;
  costUsd: number;
  cpuMs: number;
  stall?: "idle" | "repeated calls" | "repeated errors";
  limit?: keyof Budget;
};

interface ActiveSample {
  timer: NodeJS.Timeout;
  sampled: number;
  cpu: NodeJS.CpuUsage;
  previousCall?: string;
}

export function isBudget(value: unknown): value is Budget {
  return (
    object(value) &&
    Object.entries(value).every(
      ([key, n]) =>
        limits.some((limit) => limit === key) &&
        typeof n === "number" &&
        n > 0 &&
        (key === "costUsd" ? Number.isFinite(n) : isCount(n) && n < 2 ** 31),
    )
  );
}

export function readUsage(directory: string): Usage | undefined {
  let value: unknown;
  try {
    value = optionalJson(join(directory, "usage.json"));
  } catch {
    return undefined;
  }
  if (!object(value)) return undefined;

  const { toolDurationMs, costUsd, cpuMs, stall, limit, ...counts } = value;
  const valid =
    Object.keys(counts).length === Object.keys(counters).length &&
    Object.keys(counters).every((key) => isCount(counts[key])) &&
    [toolDurationMs, costUsd, cpuMs].every(
      (n) => typeof n === "number" && Number.isFinite(n) && n >= 0,
    ) &&
    (stall === undefined ||
      stall === "idle" ||
      stall === "repeated calls" ||
      stall === "repeated errors") &&
    (limit === undefined || limits.some((key) => key === limit));
  return valid ? (value as Usage) : undefined;
}

export function watchUsage(
  pi: ExtensionAPI,
  directory: string,
  budget: Budget | undefined,
  onLimit: (reason: string) => void,
): void {
  const path = join(directory, "usage.json");
  const usage: Usage = readUsage(directory) ?? {
    ...counters,
    toolDurationMs: 0,
    costUsd: 0,
    cpuMs: 0,
  };
  let active: ActiveSample | undefined;
  let lastActivity = 0;

  function stop(): void {
    if (!active) return;
    clearInterval(active.timer);
    active = undefined;
  }

  function progress(): void {
    lastActivity = Date.now();
  }

  function sample(ctx: ExtensionContext): void {
    if (!active) return;

    const now = Date.now();
    usage.durationMs += Math.max(0, now - active.sampled);
    active.sampled = now;
    usage.idleMs = Math.max(0, now - lastActivity);

    const current = process.cpuUsage();
    usage.cpuMs +=
      (current.user - active.cpu.user + current.system - active.cpu.system) /
      1000;
    active.cpu = current;
    usage.peakRssBytes = Math.max(
      usage.peakRssBytes,
      process.resourceUsage().maxRSS * 1024,
    );

    if (usage.idleMs >= 120_000) usage.stall = "idle";
    else if (usage.consecutiveErrors >= 3) usage.stall = "repeated errors";
    else if (usage.repeatedToolCalls >= 2) usage.stall = "repeated calls";
    else delete usage.stall;

    const limit = limits.find((key) => {
      const max = budget?.[key];
      if (max === undefined) return false;
      if (key === "durationSeconds") return usage.durationMs >= max * 1000;
      if (key === "idleSeconds") return usage.idleMs >= max * 1000;
      return usage[key] >= max;
    });
    if (limit) {
      usage.limit = limit;
      stop();
    }

    try {
      atomicJson(path, usage);
    } catch {
      // Missing telemetry must not disable enforcement.
    }

    if (limit) {
      try {
        onLimit(`Run budget reached: ${limit}=${budget?.[limit]}`);
      } finally {
        ctx.abort();
        ctx.shutdown();
      }
    }
  }

  pi.on("agent_start", (_event, ctx) => {
    if (usage.limit) return;
    progress();
    // Retries and queued work can start another agent before settlement.
    if (active) return;
    usage.repeatedToolCalls = 0;
    usage.consecutiveErrors = 0;
    active = {
      timer: setInterval(() => sample(ctx), 1000).unref(),
      sampled: lastActivity,
      cpu: process.cpuUsage(),
    };
    sample(ctx);
  });

  pi.on("turn_start", progress);
  pi.on("message_update", progress);
  pi.on("tool_execution_update", progress);

  pi.on("message_end", ({ message }, ctx) => {
    if (!active) return;
    progress();
    // A tool result already includes usage from its nested calls.
    if (message.role !== "assistant" && message.role !== "toolResult") return;
    const bill = message.usage;
    if (!bill) return;
    usage.inputTokens += bill.input;
    usage.outputTokens += bill.output;
    usage.cacheReadTokens += bill.cacheRead;
    usage.cacheWriteTokens += bill.cacheWrite;
    usage.totalTokens += bill.totalTokens;
    usage.costUsd += bill.cost.total;
    sample(ctx);
  });

  pi.on("tool_execution_start", ({ toolName, args }) => {
    if (!active) return;
    progress();
    // Compare in source order, not parallel completion order. Never persist
    // the arguments or their fingerprint.
    const call = createHash("sha256")
      .update(JSON.stringify([toolName, args]))
      .digest("hex");
    usage.repeatedToolCalls =
      call === active.previousCall ? usage.repeatedToolCalls + 1 : 0;
    active.previousCall = call;
  });

  pi.on("tool_execution_end", ({ isError, durationMs }, ctx) => {
    if (!active) return;
    progress();
    usage.toolCalls++;
    usage.toolDurationMs += durationMs ?? 0;
    if (isError) usage.toolErrors++;
    usage.consecutiveErrors = isError ? usage.consecutiveErrors + 1 : 0;
    sample(ctx);
  });

  pi.on("turn_end", (_event, ctx) => {
    if (!active) return;
    progress();
    usage.turns++;
    sample(ctx);
  });

  function finish(_event: unknown, ctx: ExtensionContext): void {
    sample(ctx);
    stop();
  }
  pi.on("agent_settled", finish);
  pi.on("session_shutdown", finish);
}
