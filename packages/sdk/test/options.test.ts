import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_BASE_URL,
  DEFAULT_FLUSH_INTERVAL_MS,
  DEFAULT_MAX_BATCH_BYTES,
  DEFAULT_MAX_BATCH_SIZE,
  DEFAULT_MAX_PAYLOAD_BYTES,
  DEFAULT_MAX_QUEUE_SIZE,
  resolveConfig,
} from "../src/options";
import type { Report } from "../src/report";
import type { Reincarn8Options, FetchLike, ProblemType } from "../src/types";

const noFetch: FetchLike = () => Promise.reject(new Error("not used"));

function resolve(options: Reincarn8Options, env: Record<string, string> = {}) {
  const problems: Array<{ type: ProblemType; message: string }> = [];
  const report: Report = (type, message) => problems.push({ type, message });
  const config = resolveConfig({ fetch: noFetch, ...options }, env, report);
  return { config, problems };
}

test("defaults: every option has the documented default", () => {
  const { config, problems } = resolve({ apiKey: "k" });

  assert.equal(config.enabled, true);
  assert.equal(config.endpoint, `${DEFAULT_BASE_URL}/v1/spans`);
  assert.equal(config.endpoint, "http://127.0.0.1:4000/v1/spans");
  assert.equal(config.captureContent, true);
  assert.equal(config.maxPayloadBytes, DEFAULT_MAX_PAYLOAD_BYTES);
  assert.equal(config.maxPayloadBytes, 1024 * 1024);
  assert.equal(config.maxQueueSize, DEFAULT_MAX_QUEUE_SIZE);
  assert.equal(config.maxQueueSize, 10_000);
  assert.equal(config.maxBatchSize, DEFAULT_MAX_BATCH_SIZE);
  assert.equal(config.maxBatchSize, 200);
  assert.equal(config.maxBatchBytes, DEFAULT_MAX_BATCH_BYTES);
  assert.equal(config.maxBatchBytes, 4 * 1024 * 1024);
  assert.equal(config.flushIntervalMs, DEFAULT_FLUSH_INTERVAL_MS);
  assert.equal(config.flushIntervalMs, 1000);
  assert.deepEqual(problems, []);
});

test("the API key and base URL come from options, then the environment", () => {
  const env = { REINCARN8_API_KEY: "env-key", REINCARN8_BASE_URL: "https://env.example/" };

  const fromEnv = resolve({}, env).config;
  assert.equal(fromEnv.apiKey, "env-key");
  assert.equal(fromEnv.endpoint, "https://env.example/v1/spans");

  const fromOptions = resolve({ apiKey: " opt-key ", baseUrl: "http://opt.example:4000/at//" }, env).config;
  assert.equal(fromOptions.apiKey, "opt-key");
  assert.equal(fromOptions.endpoint, "http://opt.example:4000/at/v1/spans");
});

test("without an API key, or with enabled: false, the SDK is disabled after one warning", () => {
  for (const [options, env] of [
    [{}, {}],
    [{ apiKey: "   " }, {}],
    [{ apiKey: "k", enabled: false }, {}],
    [{ enabled: false }, { REINCARN8_API_KEY: "k" }],
  ] as const) {
    const { config, problems } = resolve(options, env);
    assert.equal(config.enabled, false);
    assert.deepEqual(
      problems.map((problem) => problem.type),
      ["disabled"],
    );
  }
});

test("a base URL that is not http(s) disables the SDK", () => {
  for (const baseUrl of ["ftp://example.com", "not a url", "localhost:4000"]) {
    const { config, problems } = resolve({ apiKey: "k", baseUrl });
    assert.equal(config.enabled, false, baseUrl);
    assert.equal(problems[0]?.type, "disabled");
  }
});

test("invalid numbers fall back to the default, out-of-range ones are clamped, both reported", () => {
  const { config, problems } = resolve({
    apiKey: "k",
    maxBatchSize: 5000,
    maxQueueSize: Number.NaN,
    flushIntervalMs: -5,
    maxPayloadBytes: 10,
    maxBatchBytes: "big" as unknown as number,
  });

  // The server takes at most 1000 spans per request.
  assert.equal(config.maxBatchSize, 1000);
  assert.equal(config.maxQueueSize, 10_000);
  assert.equal(config.flushIntervalMs, 0);
  assert.equal(config.maxPayloadBytes, 1024);
  assert.equal(config.maxBatchBytes, 4 * 1024 * 1024);
  assert.equal(problems.length, 5);
  assert.ok(problems.every((problem) => problem.type === "invalid_option"));
});
