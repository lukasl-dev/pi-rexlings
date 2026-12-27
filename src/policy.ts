import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { object } from "./config.ts";

export interface Policy {
  tools?: string[];
  publish?: boolean;
  record?: "none" | "read" | "write";
}

export interface ResultSpec {
  schema: Record<string, unknown>;
}

const schemaLimit = 16 * 1024;
const resultLimit = 64 * 1024;

export function isPolicy(value: unknown): value is Policy {
  if (!object(value)) return false;
  const { tools, publish, record } = value;
  return (
    Object.keys(value).every((k) =>
      ["tools", "publish", "record"].includes(k),
    ) &&
    (tools === undefined ||
      (Array.isArray(tools) &&
        tools.length <= 256 &&
        tools.every(
          (t) => typeof t === "string" && /^[a-zA-Z0-9_.-]{1,128}$/.test(t),
        ))) &&
    (publish === undefined || typeof publish === "boolean") &&
    (record === undefined ||
      record === "none" ||
      record === "read" ||
      record === "write")
  );
}

export function isResultSpec(value: unknown): value is ResultSpec {
  if (!object(value) || Object.keys(value).some((k) => k !== "schema"))
    return false;
  const { schema } = value;
  return (
    object(schema) &&
    schema.type === "object" &&
    validSchema(schema, 0) &&
    Buffer.byteLength(JSON.stringify(schema)) <= schemaLimit
  );
}

export function installPolicy(
  pi: ExtensionAPI,
  policy: Policy | undefined,
  result: ResultSpec | undefined,
): () => unknown {
  if (policy?.tools) {
    const allowed = new Set(policy.tools);
    allowed.add("caller_ping");
    if (result) allowed.add("rex_submit");

    // Active tools control discovery. Extensions can change them later,
    // so check calls too. This limits Pi calls, not what a granted tool does.
    pi.on("session_start", () => {
      pi.setActiveTools(
        pi.getActiveTools().filter((name) => allowed.has(name)),
      );
    });
    pi.on("tool_call", ({ toolName }) => {
      if (!allowed.has(toolName))
        return { block: true, reason: "Tool not granted: " + toolName };
    });
  }

  let submitted: unknown;
  if (result) {
    pi.on("agent_start", () => {
      submitted = undefined;
    });
    pi.registerTool({
      name: "rex_submit",
      label: "Submit result",
      description: "Submit the requested structured result (up to 64 KiB).",
      promptGuidelines: [
        "Call rex_submit alone as your final action to complete the task.",
      ],
      parameters: result.schema,
      async execute(_id, args, signal) {
        const json = JSON.stringify(args);
        if (Buffer.byteLength(json) > resultLimit)
          throw new Error("Structured result exceeds 64 KiB");

        // Pi validates before tool_call hooks can mutate the arguments.
        // Check the report snapshot, loading TypeBox only inside Pi.
        const data: unknown = JSON.parse(json);
        const { Value } = await import("typebox/value");
        if (!Value.Check(result.schema, data))
          throw new Error("Structured result does not match the schema");
        signal?.throwIfAborted();
        submitted = data;
        return {
          content: [{ type: "text", text: "Result submitted." }],
          details: undefined,
          terminate: true,
        };
      },
    });
  }

  return () => submitted;
}

// Keep the schema sent to Pi a finite tree without references or patterns.
function validSchema(schema: unknown, depth: number): boolean {
  if (!object(schema) || depth > 12) return false;
  if (
    schema.description !== undefined &&
    typeof schema.description !== "string"
  )
    return false;

  const only = (...keys: string[]) =>
    Object.keys(schema).every(
      (k) => k === "type" || k === "description" || keys.includes(k),
    );
  const child = (s: unknown) => validSchema(s, depth + 1);
  switch (schema.type) {
    case "object": {
      const { properties = {}, required = [], additionalProperties } = schema;
      return (
        only("properties", "required", "additionalProperties") &&
        object(properties) &&
        Object.values(properties).every(child) &&
        Array.isArray(required) &&
        required.every(
          (k) => typeof k === "string" && Object.hasOwn(properties, k),
        ) &&
        (additionalProperties === undefined ||
          typeof additionalProperties === "boolean")
      );
    }
    case "array":
      return only("items") && child(schema.items);
    case "string":
      return (
        only("enum") &&
        (schema.enum === undefined ||
          (Array.isArray(schema.enum) &&
            schema.enum.length > 0 &&
            schema.enum.every((v) => typeof v === "string")))
      );
    case "integer":
    case "number":
    case "boolean":
    case "null":
      return only();
    default:
      return false;
  }
}
