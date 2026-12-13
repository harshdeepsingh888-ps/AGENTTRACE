import express, { type ErrorRequestHandler, type RequestHandler, type Router } from "express";

import { describeError } from "../../middleware/error.middleware";
import { ValidationError } from "../../shared/errors";
import { requireProjectId } from "../auth/auth.middleware";
import { MAX_SPANS_PER_BATCH, validateSpanBatch } from "../tracing/span-validation";
import type { IngestSpan } from "../tracing/types";
import type { TracingRouterDeps } from "../tracing/tracing.routes";
import { convertExportRequest, type WireSpan } from "./otlp-convert";

export type OtlpRouterDeps = Pick<TracingRouterDeps, "ingestSpans" | "ingestMaxBodyBytes">;

/** Rejected spans named in partialSuccess.errorMessage, at most. */
const MAX_LISTED_REJECTIONS = 10;

/** google.rpc.Status codes, for the OTLP error body. */
const GRPC_INVALID_ARGUMENT = 3;
const GRPC_UNAUTHENTICATED = 16;
const GRPC_INTERNAL = 13;

const PROTOBUF_MESSAGE =
  "AgentTrace accepts OTLP/HTTP in JSON only, not protobuf. Set OTEL_EXPORTER_OTLP_PROTOCOL=http/json " +
  "(or OTEL_EXPORTER_OTLP_TRACES_PROTOCOL) on the exporter.";

/** 415 before the body is read: only JSON is parsed. */
const requireJson: RequestHandler = (request, _response, next) => {
  if (request.is("application/json")) {
    next();
    return;
  }
  const message = request.is(["application/x-protobuf", "application/protobuf"])
    ? PROTOBUF_MESSAGE
    : 'Content-Type must be application/json (OTLP/HTTP JSON). Set OTEL_EXPORTER_OTLP_PROTOCOL=http/json on the exporter.';
  next(Object.assign(new Error(message), { otlpStatus: 415 }));
};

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
 * POST /otlp/v1/traces: OTLP/HTTP JSON trace export, authenticated with an
 * AgentTrace API key (OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer <key>").
 * Answers an ExportTraceServiceResponse: {} when every span was stored,
 * or partialSuccess with the rejected count and why.
 */
export function createOtlpRouter(auth: RequestHandler, deps: OtlpRouterDeps): Router {
  const router = express.Router();
  router.use(auth);
  router.post(
    "/v1/traces",
    requireJson,
    express.json({ limit: deps.ingestMaxBodyBytes, type: "application/json" }),
    async (request, response) => {
      const projectId = requireProjectId(request);
      const converted = convertExportRequest(request.body);
      if (!converted.ok) {
        throw new ValidationError(converted.message);
      }
      if (converted.spans.length > MAX_SPANS_PER_BATCH) {
        throw new ValidationError(
          `An export may hold at most ${MAX_SPANS_PER_BATCH} spans; got ${converted.spans.length}. Lower the exporter's batch size (OTEL_BSP_MAX_EXPORT_BATCH_SIZE).`,
        );
      }
      const { spans, rejected } = acceptSpans(converted.spans);
      if (spans.length > 0) {
        await deps.ingestSpans(projectId, spans);
      }
      if (rejected.length === 0) {
        response.status(200).json({});
        return;
      }
      const listed = rejected.slice(0, MAX_LISTED_REJECTIONS).join("; ");
      const more = rejected.length > MAX_LISTED_REJECTIONS ? `; and ${rejected.length - MAX_LISTED_REJECTIONS} more` : "";
      response.status(200).json({
        partialSuccess: {
          // int64 in proto3 JSON: a decimal string.
          rejectedSpans: String(rejected.length),
          errorMessage: `${rejected.length} of ${converted.spans.length} spans were rejected: ${listed}${more}`,
        },
      });
    },
  );
  router.use(otlpErrorHandler);
  return router;
}

/** OTLP errors are a google.rpc.Status in JSON: { code, message }. */
const otlpErrorHandler: ErrorRequestHandler = (error: unknown, _request, response, next) => {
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
    response.set("WWW-Authenticate", 'Bearer realm="agenttrace"');
  }
  const code =
    described.status === 401 ? GRPC_UNAUTHENTICATED : described.status >= 500 ? GRPC_INTERNAL : GRPC_INVALID_ARGUMENT;
  response.status(described.status).json({ code, message: described.message });
};
