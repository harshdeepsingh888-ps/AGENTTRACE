/**
 * JSON value types shared by every module. They live here rather than in
 * a feature module so tracing does not depend on the legacy execution
 * module, which the roadmap removes in Phase 4.
 */

export type JsonPrimitive = string | number | boolean | null;

export type JsonValue =
  | JsonPrimitive
  | JsonValue[]
  | { [key: string]: JsonValue };

export type JsonObject = { [key: string]: JsonValue };
