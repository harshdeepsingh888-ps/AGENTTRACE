import { gunzipSync } from "node:zlib";

import type { ExportedSpan, FetchLike, FetchResponseLike } from "../../src/types";

export interface RecordedRequest {
  url: string;
  headers: Record<string, string>;
  /** The body as sent: a string, or gzip bytes. */
  rawBody: Uint8Array | string;
  /** The decompressed JSON text. */
  text: string;
  spans: ExportedSpan[];
  signal: AbortSignal;
}

export interface FakeResponse {
  status: number;
  body?: string;
  headers?: Record<string, string>;
}

type Reply = FakeResponse | Error | ((request: RecordedRequest) => FakeResponse | Error);

export function reply(status: number, body = "", headers: Record<string, string> = {}): FakeResponse {
  return { status, body, headers };
}

const ACCEPTED = reply(200, '{"accepted":1,"duplicates":0}');

/**
 * Records every request and answers from a script: queued replies first,
 * then the fallback (200 unless changed). No network.
 */
export class FakeFetch {
  readonly requests: RecordedRequest[] = [];
  private readonly script: Reply[] = [];
  fallback: Reply = ACCEPTED;

  /** Queues replies for the next requests, in order. */
  thenReply(...replies: Reply[]): this {
    this.script.push(...replies);
    return this;
  }

  get spans(): ExportedSpan[] {
    return this.requests.flatMap((request) => request.spans);
  }

  readonly fetch: FetchLike = async (url, init) => {
    const text =
      typeof init.body === "string" ? init.body : gunzipSync(init.body).toString("utf8");
    const request: RecordedRequest = {
      url,
      headers: { ...init.headers },
      rawBody: init.body,
      text,
      spans: (JSON.parse(text) as { spans: ExportedSpan[] }).spans,
      signal: init.signal,
    };
    this.requests.push(request);

    const next = this.script.shift() ?? this.fallback;
    const answer = typeof next === "function" ? next(request) : next;
    if (answer instanceof Error) {
      throw answer;
    }
    const headers = new Map(
      Object.entries(answer.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]),
    );
    const response: FetchResponseLike = {
      status: answer.status,
      headers: { get: (name) => headers.get(name.toLowerCase()) ?? null },
      text: async () => answer.body ?? "",
    };
    return response;
  };
}
