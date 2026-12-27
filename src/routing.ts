import { join } from "node:path";
import { atomicJson, isStringArray, optionalJson, uuid } from "./artifacts.ts";
import { object } from "./config.ts";

export const triggers = [
  "completed",
  "failed",
  "help",
  "artifact_published",
] as const;

export type Trigger = (typeof triggers)[number];

interface Route {
  source: string;
  target: string;
  events: Trigger[];
}

function isRoute(value: unknown): value is Route {
  return (
    object(value) &&
    typeof value.source === "string" &&
    uuid.test(value.source) &&
    typeof value.target === "string" &&
    uuid.test(value.target) &&
    isStringArray(value.events) &&
    value.events.every((e) => triggers.some((t) => t === e))
  );
}

// Address groups explicitly with @name. Membership stores immutable IDs,
// never labels that might later name another agent.
export class Routing {
  readonly #path: string;
  #groups = new Map<string, string[]>();
  #routes: Route[] = [];

  constructor(root: string) {
    this.#path = join(root, "routing.json");
  }

  load(): void {
    const data = optionalJson(this.#path);
    if (data === undefined) return;
    if (
      !object(data) ||
      !object(data.groups) ||
      !Array.isArray(data.routes) ||
      !data.routes.every(isRoute)
    )
      throw new Error("Invalid routing manifest");

    for (const [name, ids] of Object.entries(data.groups)) {
      if (!isStringArray(ids) || !ids.every((id) => uuid.test(id)))
        throw new Error("Invalid agent group");
      this.#groups.set(name, ids);
    }
    this.#routes = data.routes;
  }

  members(name: string): string[] {
    const members = this.#groups.get(name);
    if (!members) throw new Error("Unknown agent group: " + name);
    return [...members];
  }

  group(name: string, members: string[]): void {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(name) || members.length > 128)
      throw new Error("Invalid group name or too many members");
    const groups = new Map(this.#groups);
    if (members.length) groups.set(name, [...new Set(members)]);
    else groups.delete(name);
    this.#save(groups, this.#routes);
  }

  subscribe(next: Route): void {
    if (!isRoute(next)) throw new Error("Invalid subscription");
    const routes = this.#routes.filter(
      (r) => r.source !== next.source || r.target !== next.target,
    );
    if (next.events.length) {
      const seen = new Set([next.target]);
      for (const node of seen) {
        if (node === next.source) throw new Error("Subscription cycle");
        for (const r of routes) if (r.source === node) seen.add(r.target);
      }
      routes.push(next);
    }
    this.#save(this.#groups, routes);
  }

  targets(source: string, outcome: string, outputs: boolean): string[] {
    return this.#routes
      .filter(
        (r) =>
          r.source === source &&
          r.events.some(
            (e) => e === outcome || (e === "artifact_published" && outputs),
          ),
      )
      .map((r) => r.target);
  }

  #save(groups: Map<string, string[]>, routes: Route[]): void {
    if (groups.size > 64 || routes.length > 256)
      throw new Error("Routing table full");
    atomicJson(this.#path, { groups: Object.fromEntries(groups), routes });
    this.#groups = groups;
    this.#routes = routes;
  }
}
