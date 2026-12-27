import { existsSync } from "node:fs";
import { join, normalize } from "node:path";
import { atomicJson, optionalJson, privateDirectory } from "./artifacts.ts";
import { counter, parseEvent, type Command } from "./mail.ts";
import type { Rex } from "./rex.ts";

export interface RemoteTarget {
  directory: string;
  rex: Rex;
}

// The launcher supplies the destination profile path. Never let a report
// choose the local destination or expand a pattern on the remote host.
export function remotePath(value: unknown, id: string): string {
  if (
    typeof value !== "string" ||
    !value.startsWith("/") ||
    normalize(value) !== value ||
    !value.endsWith(`/rexlings/incoming/${id}`) ||
    /[?*\[\]\\\x00-\x1f]/.test(value)
  )
    throw new Error("Invalid remote run directory");
  return value;
}

export class Channel {
  readonly #local: string;
  readonly #remote: RemoteTarget | undefined;

  constructor(local: string, remote?: RemoteTarget) {
    this.#local = local;
    this.#remote = remote;
  }

  async send(index: number, command: Command): Promise<void> {
    const name = `in-${index}.json`;
    const path = join(this.#local, name);
    atomicJson(path, command);
    if (this.#remote)
      await this.#remote.rex.copy(
        path,
        ":" + join(this.#remote.directory, name),
      );
  }

  async *events(agent: string, after: number) {
    const head = counter(await this.#fetch("head.json"));
    for (let i = after + 1; i <= head; i++)
      yield parseEvent(optionalJson(await this.#fetch(`out-${i}.json`)), agent);
  }

  async collect(batches: readonly string[] | undefined): Promise<void> {
    if (!this.#remote || !batches?.length) return;
    const outputs = join(this.#local, "outputs");
    privateDirectory(outputs);
    for (const batch of batches) {
      const path = join(outputs, batch);
      if (!existsSync(path))
        await this.#remote.rex.copy(
          ":" + join(this.#remote.directory, "outputs", batch),
          path,
          true,
        );
    }
  }

  async #fetch(name: string): Promise<string> {
    const path = join(this.#local, name);
    if (this.#remote)
      await this.#remote.rex.copy(
        ":" + join(this.#remote.directory, name),
        path,
      );
    return path;
  }
}
