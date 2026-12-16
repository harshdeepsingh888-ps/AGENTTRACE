import express, {
  type ErrorRequestHandler,
  type Request,
  type RequestHandler,
  type Response,
  type Router,
} from "express";

import { requireSupportedEncoding } from "../../middleware/content-encoding";
import { describeError } from "../../middleware/error.middleware";
import { ValidationError } from "../../shared/errors";
import { requireProjectId } from "../auth/auth.middleware";
import { MAX_SPANS_PER_BATCH, validateSpanBatch } from "../tracing/span-validation";
import type { IngestSpan } from "../tracing/types";
import type { TracingRouterDeps } from "../tracing/tracing.routes";
import { convertExportRequest, type WireSpan } from "./otlp-convert";
import { decodeExportRequest, encodeExportResponse, encodeStatus, ProtobufDecodeError, TooManySpansError } from "./otlp-protobuf";

export type OtlpRouterDeps = Pick<TracingRouterDeps, "ingestSpans" | "ingestMaxBodyBytes">;

/** Rejected spans named in partialSuccess.errorMessage, at most. */
const MAX_LISTED_REJECTIONS = 10;

/** google.rpc.Status codes, for the OTLP error body. */
const GRPC_INVALID_ARGUMENT = 3;
const GRPC_UNAUTHENTICATED = 16;
const GRPC_INTERNAL = 13;

const JSON_TYPE = "application/json";
const PROTOBUF_TYPE = "application/x-protobuf";

function isProtobuf(request: Request): boolean {
  return request.is(PROTOBUF_TYPE) === PROTOBUF_TYPE;
}

/** 415 before the body is read: only OTLP/HTTP's two encodings are parsed. */
const requireOtlpHttp: RequestHandler = (request, _response, next) => {
  if (request.is([JSON_TYPE, PROTOBUF_TYPE])) {
    next();
    return;
  }
  const message =
    `Content-Type must be ${PROTOBUF_TYPE} or ${JSON_TYPE} (OTLP/HTTP). ` +
    "Set OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf or http/json on the exporter; gRPC is not supported.";
  next(Object.assign(new Error(message), { otlpStatus: 415 }));
};

function tooManySpans(got: string): ValidationError {
  return new ValidationError(
    `An export may hold at most ${MAX_SPANS_PER_BATCH} spans; got ${got}. Lower the exporter's batch size (OTEL_BSP_MAX_EXPORT_BATCH_SIZE).`,
  );
}

/** The spans in a JSON body. Anything malformed counts as none: the conversion reports it. */
function countSpans(body: unknown): number {
  const list = (value: unknown, key: string): unknown[] => {
    const items: unknown = typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
    return Array.isArray(items) ? items : [];
  };
  let count = 0;
  for (const resourceSpans of list(body, "resourceSpans")) {
    for (const scopeSpans of list(resourceSpans, "scopeSpans")) {
      count += list(scopeSpans, "spans").length;
    }
  }
  return count;
}

/**
 * The request as the object its JSON form parses to. An export with too many
 * spans is refused here, before any is converted: converting millions of
 * them would hold up every other request for seconds.
 */
function readExportRequest(request: Request): unknown {
  if (!isProtobuf(request)) {
    const count = countSpans(request.body);
    if (count > MAX_SPANS_PER_BATCH) {
      throw tooManySpans(String(count));
    }
    return request.body;
  }
  const body: unknown = request.body;
  try {
    return decodeExportRequest(Buffer.isBuffer(body) ? body : Buffer.alloc(0), MAX_SPANS_PER_BATCH);
  } catch (error) {
    if (error instanceof TooManySpansError) {
      throw tooManySpans(`more than ${MAX_SPANS_PER_BATCH}`);
    }
    if (error instanceof ProtobufDecodeError) {
      throw new ValidationError(
        `The body must be an OTLP ExportTraceServiceRequest in protobuf: ${error.message}`,
      );
    }
    throw error;
  }
}

function sendProtobuf(response: Response, status: number, message: Buffer): void {
  response.status(status).set("Content-Type", PROTOBUF_TYPE).send(message);
}

interface Accepted {
  spans: IngestSpan[];
  rejected: string[];
}

/**
 * The spans that pass /v1/spans validation, each judged on its own, so one
 * bad span rejects only itself (OTLP partial success). A span repeating an
 * earlier one's ids in the same request is rejected too.
 */
function acceptSpans(wire: readonly WireSpan[]): Accepted {
  const valid: WireSpan[] = [];
  const rejected: string[] = [];
  const seen = new Set<string>();
  wire.forEach((span, index) => {
    const label = `span ${index}${typeof span.name === "string" ? ` (${span.name})` : ""}`;
    const result = validateSpanBatch({ spans: [span] });
    if (!result.ok) {
      const issue = result.issues[0];
      rejected.push(`${label}: ${issue === undefined ? result.message : `${issue.field} ${issue.message}`}`);
      return;
    }
    const key = `${String(span.traceId)}/${String(span.spanId)}`;
    if (seen.has(key)) {
      rejected.push(`${label}: repeats the traceId and spanId of an earlier span in this request`);
      return;
    }
    seen.add(key);
    valid.push(span);
  });
  if (valid.length === 0) {
    return { spans: [], rejected };
  }
  const batch = validateSpanBatch({ spans: valid });
  if (!batch.ok) {
    // Each span passed alone and the ids are distinct, so this cannot happen.
    throw new Error(`OTLP spans that passed one by one failed together: ${batch.message}`);
  }
  return { spans: batch.spans, rejected };
}

/**
 * POST /otlp/v1/traces: OTLP/HTTP trace export, in protobuf or JSON (the
 * answer is in the request's encoding), authenticated with a
 * Reincarn8 API key (OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer <key>").
 * Answers an ExportTraceServiceResponse: {} when every span was stored,
 * or partialSuccess with the rejected count and why.
 */
export function createOtlpRouter(auth: RequestHandler, deps: OtlpRouterDeps): Router {
  const router = express.Router();
  router.use(auth);
  router.post(
    "/v1/traces",
    requireOtlpHttp,
    requireSupportedEncoding,
    express.json({ limit: deps.ingestMaxBodyBytes, type: JSON_TYPE }),
    express.raw({ limit: deps.ingestMaxBodyBytes, type: PROTOBUF_TYPE }),
    async (request, response) => {
      const projectId = requireProjectId(request);
      const converted = convertExportRequest(readExportRequest(request));
      if (!converted.ok) {
        throw new ValidationError(converted.message);
      }
      const { spans, rejected } = acceptSpans(converted.spans);
      if (spans.length > 0) {
        await deps.ingestSpans(projectId, spans);
      }
      const protobuf = isProtobuf(request);
      if (rejected.length === 0) {
        if (protobuf) {
          sendProtobuf(response, 200, encodeExportResponse());
        } else {
          response.status(200).json({});
        }
        return;
      }
      const listed = rejected.slice(0, MAX_LISTED_REJECTIONS).join("; ");
      const more = rejected.length > MAX_LISTED_REJECTIONS ? `; and ${rejected.length - MAX_LISTED_REJECTIONS} more` : "";
      const errorMessage = `${rejected.length} of ${converted.spans.length} spans were rejected: ${listed}${more}`;
      if (protobuf) {
        sendProtobuf(response, 200, encodeExportResponse({ rejectedSpans: rejected.length, errorMessage }));
        return;
      }
      // int64 in proto3 JSON: a decimal string.
      response.status(200).json({ partialSuccess: { rejectedSpans: String(rejected.length), errorMessage } });
    },
  );
  router.use(otlpErrorHandler);
  return router;
}

/** OTLP errors are a google.rpc.Status, { code, message }, in the request's encoding. */
const otlpErrorHandler: ErrorRequestHandler = (error: unknown, request, response, next) => {
  if (response.headersSent) {
    next(error);
    return;
  }
  const otlpStatus =
    typeof error === "object" && error !== null && "otlpStatus" in error && typeof error.otlpStatus === "number"
      ? error.otlpStatus
      : undefined;
  const described =
    otlpStatus !== undefined && error instanceof Error
      ? { status: otlpStatus, message: error.message }
      : describeError(error);
  if (described.status === 401) {
    response.set("WWW-Authenticate", 'Bearer realm="reincarn8"');
  }
  const code =
    described.status === 401 ? GRPC_UNAUTHENTICATED : described.status >= 500 ? GRPC_INTERNAL : GRPC_INVALID_ARGUMENT;
  if (isProtobuf(request)) {
    sendProtobuf(response, described.status, encodeStatus({ code, message: described.message }));
    return;
  }
  response.status(described.status).json({ code, message: described.message });
};
