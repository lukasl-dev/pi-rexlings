import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, join } from "node:path";
import { atomicJson, childResult } from "./artifacts.ts";
import { object } from "./config.ts";
import { runAttached, terminalLocation } from "./launch.ts";
import { claimSession } from "./ownership.ts";

// virtiofs shares the session file but not SQLite's kernel locks. Keep
// ownership in the Rex terminal for the entire lifetime of the guest.
async function sessionId(path: string): Promise<string> {
  if (!existsSync(path)) {
    const id = randomUUID();
    const header = {
      type: "session",
      version: 3,
      id,
      timestamp: new Date().toISOString(),
      cwd: process.cwd(),
    };
    writeFileSync(path, JSON.stringify(header) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
    return id;
  }

  const file = await open(path, "r");
  try {
    for await (const line of file.readLines()) {
      const header: unknown = JSON.parse(line);
      if (
        object(header) &&
        header.type === "session" &&
        typeof header.id === "string" &&
        header.id
      )
        return header.id;
      break;
    }
    throw new Error("Missing Pi session header");
  } finally {
    await file.close();
  }
}

const [profile, directory, session, expected, program, ...args] =
  process.argv.slice(2);
if (!profile || !directory || !session || !expected || !program)
  throw new Error("Invalid microVM launch");

try {
  if (terminalLocation().rexSession !== expected)
    throw new Error("Wrong Rex session for microVM");

  const id = await sessionId(session);
  const release = claimSession(profile, id);
  try {
    process.exitCode = await runAttached(program, args, {
      ...process.env,
      PI_REXLINGS_VM_SESSION: id,
    });
  } finally {
    release();
  }
} catch (error) {
  atomicJson(
    join(directory, "result.json"),
    childResult(basename(directory), "failed", String(error)),
  );
  throw error;
}
