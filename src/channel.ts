import { existsSync } from "node:fs";
import { join, normalize } from "node:path";
import {
  atomicJson,
  optionalJson,
  privateDirectory,
  type Run,
  type ChildResult,
} from "./artifacts.ts";
import { counter, parseEvent, type Command } from "./mail.ts";
import type { Rex } from "./rex.ts";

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
  readonly #remote: string | undefined;
  readonly #rex: Rex;

  constructor(root: string, run: Run, rex: Rex) {
    this.#local = join(root, run.id);
    this.#rex = rex;
    if (run.remoteHost) this.#remote = remotePath(run.remoteDirectory, run.id);
  }

  async send(index: number, command: Command) {
    const name = `in-${index}.json`;
    const path = join(this.#local, name);
    atomicJson(path, command);
    if (this.#remote)
      await this.#rex.copy(path, ":" + join(this.#remote, name));
  }

  async *events(agent: string, after: number) {
    const head = counter(await this.#fetch("head.json"));
    for (let i = after + 1; i <= head; i++) {
      const path = await this.#fetch(`out-${i}.json`);
      yield parseEvent(optionalJson(path), agent);
    }
  }

  async collect(result: ChildResult) {
    if (!this.#remote || !result.outputs?.length) return;
    const outputs = join(this.#local, "outputs");
    privateDirectory(outputs);
    for (const batch of result.outputs) {
      const path = join(outputs, batch);
      if (!existsSync(path))
        await this.#rex.copy(
          ":" + join(this.#remote, "outputs", batch),
          path,
          true,
        );
    }
  }

  async #fetch(name: string) {
    const path = join(this.#local, name);
    if (this.#remote)
      await this.#rex.copy(":" + join(this.#remote, name), path);
    return path;
  }
}
