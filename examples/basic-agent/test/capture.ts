import { gunzipSync } from "node:zlib";

import type { ExportedSpan, FetchLike } from "@agenttrace/sdk";

/** A transport that keeps every span the SDK sends and answers 200. */
export function captureTransport(): { spans: ExportedSpan[]; fetch: FetchLike } {
  const spans: ExportedSpan[] = [];
  const fetch: FetchLike = async (_url, init) => {
    const text = typeof init.body === "string" ? init.body : gunzipSync(init.body).toString("utf8");
    spans.push(...(JSON.parse(text) as { spans: ExportedSpan[] }).spans);
    return { status: 200, headers: { get: () => null }, text: async () => "{}" };
  };
  return { spans, fetch };
}
