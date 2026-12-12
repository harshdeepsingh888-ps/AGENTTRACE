import type { JsonObject } from "../execution/types";
import type { NodeId } from "../graph/types";
import {
  createNodeTypeRegistry,
  type NodeTypeHandler,
  type NodeTypeRegistry,
} from "./node-types";

/**
 * Deterministic node types that need no LLM, network or API keys, so the
 * whole pipeline (execution, persistence, HTTP) can be exercised and
 * tested end to end. Config is validated when each node runs: a bad
 * config becomes that node's failed result, which the debugger shows
 * like any other failure.
 */

export class NodeConfigError extends Error {
  constructor(nodeId: NodeId, type: string, problem: string) {
    super(`Invalid config for node "${nodeId}" (type "${type}"): ${problem}`);
    this.name = "NodeConfigError";
  }
}

function hasOwn(object: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

/**
 * Rejects keys a type does not understand, so a typo such as `templat`
 * fails loudly instead of being silently ignored.
 */
function assertOnlyKeys(
  nodeId: NodeId,
  type: string,
  config: JsonObject,
  allowedKeys: readonly string[],
): void {
  const unexpectedKeys = Object.keys(config).filter((key) => !allowedKeys.includes(key));

  if (unexpectedKeys.length > 0) {
    const allowed = allowedKeys.length === 0 ? "none" : allowedKeys.join(", ");
    throw new NodeConfigError(
      nodeId,
      type,
      `unexpected key(s) ${unexpectedKeys.join(", ")} (allowed: ${allowed})`,
    );
  }
}

/** Returns `config.value` as-is; null, false, 0 and "" are all valid values. */
const constantNodeType: NodeTypeHandler = async ({ nodeId, config }) => {
  assertOnlyKeys(nodeId, "constant", config, ["value"]);

  if (!hasOwn(config, "value")) {
    throw new NodeConfigError(nodeId, "constant", "config.value is required");
  }

  return config.value;
};

/** Returns every direct parent's output, keyed by parent id. */
const mergeNodeType: NodeTypeHandler = async ({ nodeId, config, parentOutputs }) => {
  assertOnlyKeys(nodeId, "merge", config, []);

  return { ...parentOutputs };
};

// `{{A}}` and `{{ A }}` both name parent "A"; braces cannot appear in a name.
const PLACEHOLDER_PATTERN = /\{\{\s*([^{}]+?)\s*\}\}/g;

/**
 * Replaces each `{{parentId}}` in config.template with that parent's
 * output: strings are inserted as-is, anything else as JSON. A placeholder
 * naming a node that is not a direct parent is an error rather than being
 * left in place, because in a debugger a silent typo is worse than a
 * failed node.
 */
const templateNodeType: NodeTypeHandler = async ({ nodeId, config, parentOutputs }) => {
  assertOnlyKeys(nodeId, "template", config, ["template"]);

  const { template } = config;
  if (typeof template !== "string") {
    throw new NodeConfigError(nodeId, "template", "config.template must be a string");
  }

  // A replacer function, not a replacement string, so `$&`, `$1` and
  // similar sequences inside a parent's output are inserted literally.
  return template.replace(PLACEHOLDER_PATTERN, (placeholder: string, parentId: string) => {
    if (!hasOwn(parentOutputs, parentId)) {
      const parents = Object.keys(parentOutputs);
      throw new NodeConfigError(
        nodeId,
        "template",
        `placeholder ${placeholder} does not name a direct parent ` +
          `(parents: ${parents.length === 0 ? "none" : parents.join(", ")})`,
      );
    }

    const output = parentOutputs[parentId];
    return typeof output === "string" ? output : JSON.stringify(output);
  });
};

/** Always fails with `config.message`, for exercising failure paths. */
const failNodeType: NodeTypeHandler = async ({ nodeId, config }) => {
  assertOnlyKeys(nodeId, "fail", config, ["message"]);

  const { message } = config;
  if (typeof message !== "string" || message.length === 0) {
    throw new NodeConfigError(nodeId, "fail", "config.message must be a non-empty string");
  }

  throw new Error(message);
};

export function createDefaultNodeTypeRegistry(): NodeTypeRegistry {
  const registry = createNodeTypeRegistry();

  registry.registerNodeType("constant", constantNodeType);
  registry.registerNodeType("merge", mergeNodeType);
  registry.registerNodeType("template", templateNodeType);
  registry.registerNodeType("fail", failNodeType);

  return registry;
}
