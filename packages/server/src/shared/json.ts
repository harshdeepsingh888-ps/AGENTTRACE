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

/**
 * The deepest a stored JSON value may nest arrays and objects. Much deeper
 * values overflow the stack of recursive code (JSON.stringify, which
 * node-postgres runs on every JSONB parameter, among it), so they are
 * rejected first. The SDK cuts payloads at 64 levels, well inside this.
 */
export const MAX_JSON_DEPTH = 128;

/**
 * True if `value` nests arrays and objects more than `maxDepth` levels
 * deep. Iterative, and it stops at the first level too deep, so a value
 * of any depth is safe and quick to check.
 */
export function exceedsJsonDepth(value: unknown, maxDepth: number = MAX_JSON_DEPTH): boolean {
  const pending: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    if (typeof entry.value !== "object" || entry.value === null) {
      continue;
    }
    const depth = entry.depth + 1;
    if (depth > maxDepth) {
      return true;
    }
    const children: unknown[] = Array.isArray(entry.value) ? entry.value : Object.values(entry.value);
    for (const child of children) {
      pending.push({ value: child, depth });
    }
  }
  return false;
}
