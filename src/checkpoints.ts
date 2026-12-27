import { randomUUID } from "node:crypto";
import { mkdirSync, statSync } from "node:fs";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  atomicJson,
  optionalJson,
  privateDirectory,
  thinkingLevels,
  uuid,
  type Run,
} from "./artifacts.ts";
import { absolutePath, object } from "./config.ts";
import type { Launch } from "./host.ts";
import { validOptions, type Options } from "./options.ts";
import { prepareSession } from "./sessions.ts";
import { managedWorkspace, prepareWorkspace } from "./workspace.ts";

export async function checkpoint(
  root: string,
  run: Run,
  includeWorkspace: boolean,
): Promise<{ id: string; workspace: boolean }> {
  if (run.remoteHost !== undefined)
    throw new Error("Checkpoints require a local agent");
  if (run.workspace?.mode === "overlay")
    throw new Error("Export overlay changes before closing the agent");

  const completed =
    run.phase === "finished" && run.result.outcome === "completed";
  const idlePersistent =
    run.phase === "running" && run.persistent && run.activity === "idle";
  if (run.cancelled || (!completed && !idlePersistent))
    throw new Error("Expected an idle persistent agent or a completed run");

  const source = run.sessionFile ?? run.result?.session;
  if (!absolutePath(source)) throw new Error("Missing local Pi session path");
  // Pi defers creating a session file. The initial idle event can arrive
  // before the first conversation, but a working/report pair rules it out.
  const empty =
    run.persistent &&
    (run.received ?? 0) <= 1 &&
    source === resolve(root, run.id, "session.jsonl") &&
    !statSync(source, { throwIfNoEntry: false });

  const id = randomUUID();
  const base = resolve(root, "checkpoints");
  privateDirectory(base);
  const directory = join(base, id);
  mkdirSync(directory, { mode: 0o700 });

  try {
    if (!empty)
      prepareSession({ mode: "clone", source }, directory, run.cwd, undefined);
    const cwd = includeWorkspace
      ? await prepareWorkspace(
          directory,
          run.cwd,
          { mode: "snapshot" },
          managedWorkspace(join(root, run.id), run.cwd) &&
            !statSync(join(run.cwd, ".git"), { throwIfNoEntry: false }),
        )
      : run.cwd;

    atomicJson(join(directory, "checkpoint.json"), {
      version: 1,
      id,
      cwd,
      snapshot: includeWorkspace,
      history: !empty,
      model: run.model,
      thinking: run.thinking,
      ...retained(run),
    });
    return { id, workspace: includeWorkspace };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

export async function restoreCheckpoint(
  root: string,
  id: string,
  task?: string,
  remote = false,
): Promise<Launch> {
  if (!uuid.test(id)) throw new Error("Invalid checkpoint ID");

  const directory = resolve(root, "checkpoints", id);
  const saved = optionalJson(join(directory, "checkpoint.json"));
  if (!object(saved)) throw new Error("Checkpoint not found: " + id);

  const thinking = thinkingLevels.find((level) => level === saved.thinking);
  const valid =
    saved.version === 1 &&
    saved.id === id &&
    typeof saved.history === "boolean" &&
    typeof saved.snapshot === "boolean" &&
    absolutePath(saved.cwd) &&
    typeof saved.model === "string" &&
    thinking !== undefined &&
    validOptions(saved);
  if (!valid) throw new Error("Invalid checkpoint: " + id);

  const source = join(directory, "session.jsonl");
  if (saved.history && !statSync(source).isFile())
    throw new Error("Missing checkpoint history");

  let cwd = saved.cwd as string;
  if (saved.snapshot) {
    if (remote) throw new Error("Remote restore requires history only");
    cwd = await mkdtemp(resolve(root, "restore-"));
    try {
      await cp(saved.cwd as string, cwd, {
        recursive: true,
        verbatimSymlinks: true,
      });
    } catch (error) {
      await rm(cwd, { recursive: true, force: true });
      throw error;
    }
  }

  return {
    ...retained(saved),
    cwd,
    model: saved.model as string,
    thinking,
    persistent: true,
    piSession: saved.history ? { mode: "clone", source } : { mode: "new" },
    ...(task !== undefined && { task }),
  };
}

// A fork gets fresh messaging permissions and no inherited environment.
function retained({ execution, resources, policy, budget }: Options) {
  return {
    ...(execution && { execution }),
    ...(resources && { resources }),
    ...(policy && { policy }),
    ...(budget && { budget }),
  };
}
