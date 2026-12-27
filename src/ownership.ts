import { createHash } from "node:crypto";
import { join } from "node:path";
import { privateDirectory } from "./artifacts.ts";

export function sessionKey(id: string): string {
  return createHash("sha256").update(id).digest("hex").slice(0, 24);
}

// Keep the lock in the process writing the Pi session, not its parent.
// A kernel-backed lock also releases on forced Rex block closure.
export function claimSession(profile: string, id: string): () => void {
  const root = join(profile, "rexlings", "locks");
  privateDirectory(root);

  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const lock = new DatabaseSync(join(root, sessionKey(id) + ".sqlite"));
  try {
    lock.exec("BEGIN IMMEDIATE");
  } catch (error) {
    lock.close();
    throw new Error("Pi session already in use by Rexlings", { cause: error });
  }
  return () => lock.close();
}
