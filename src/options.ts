import {
  isEnvironment,
  isExecution,
  isResources,
  type Environment,
  type Execution,
  type Resources,
} from "./execution.ts";
import {
  isPolicy,
  isResultSpec,
  type Policy,
  type ResultSpec,
} from "./policy.ts";
import { isBudget, type Budget } from "./usage.ts";
import { isWorkspace, type Workspace } from "./workspace.ts";

export type Options = {
  execution?: Execution;
  resources?: Resources;
  environment?: Environment;
  workspace?: Workspace;
  budget?: Budget;
  policy?: Policy;
  resultSpec?: ResultSpec;
};

export function validOptions(input: Record<string, unknown>): boolean {
  return (
    (input.execution === undefined || isExecution(input.execution)) &&
    (input.resources === undefined || isResources(input.resources)) &&
    (input.environment === undefined || isEnvironment(input.environment)) &&
    (input.workspace === undefined || isWorkspace(input.workspace)) &&
    (input.budget === undefined || isBudget(input.budget)) &&
    (input.policy === undefined || isPolicy(input.policy)) &&
    (input.resultSpec === undefined || isResultSpec(input.resultSpec))
  );
}

export function launchOptions(input: Options): Options {
  const options: Options = {
    ...(input.execution !== undefined && { execution: input.execution }),
    ...(input.resources !== undefined && { resources: input.resources }),
    ...(input.environment !== undefined && { environment: input.environment }),
    ...(input.workspace !== undefined && { workspace: input.workspace }),
    ...(input.budget !== undefined && { budget: input.budget }),
    ...(input.policy !== undefined && { policy: input.policy }),
    ...(input.resultSpec !== undefined && { resultSpec: input.resultSpec }),
  };
  if (!validOptions(options)) throw new Error("Invalid launch options");

  const mode = options.workspace?.mode;
  if (mode === "readonly" || mode === "overlay") {
    const execution = options.execution;
    if (execution && (execution.backend !== "bubblewrap" || execution.writable))
      throw new Error("Expected Bubblewrap without a writable host bind");
    if (mode === "overlay" && execution?.scope === "workload")
      throw new Error("An overlay must span the entire agent lifetime");
    options.execution ??= { backend: "bubblewrap" };
  }

  return options;
}
