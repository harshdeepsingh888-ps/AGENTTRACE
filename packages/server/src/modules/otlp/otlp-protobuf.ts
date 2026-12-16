import { MAX_JSON_DEPTH } from "../../shared/json";

/**
 * The protobuf side of OTLP/HTTP: decodes an ExportTraceServiceRequest to
 * the object its proto3 JSON form parses to, which convertExportRequest
 * then reads, so both encodings share one conversion. Also encodes the two
 * small messages the route answers with.
 *
 * Only the fields the conversion reads, plus kind and flags, are decoded.
 * Field numbers are those of opentelemetry-proto (trace/v1, common/v1,
 * resource/v1, collector/trace/v1). As protobuf parsers do:
 *   - an unknown field, or a known one with another wire type, is skipped;
 *   - an absent string, bytes or number field has its default value;
 *   - a repeated scalar field keeps the last value, and a repeated message
 *     field is merged.
 */

/** The bytes are not a valid protobuf message. The message is safe to return. */
export class ProtobufDecodeError extends Error {}

/** The request holds more spans than the caller takes. */
export class TooManySpansError extends Error {}

/** How many more spans may be decoded. */
interface SpanBudget {
  left: number;
}

const VARINT = 0;
const FIXED64 = 1;
const LENGTH_DELIMITED = 2;
const START_GROUP = 3;
const END_GROUP = 4;
const FIXED32 = 5;

/** How deep groups (an old feature OTLP never uses) may nest, as in other parsers. */
const MAX_GROUP_DEPTH = 100;

// ignoreBOM keeps a leading U+FEFF, which is part of the string.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Reads one message: the bytes of `buffer` from `position` to `end`. */
class Reader {
  constructor(
    private readonly buffer: Buffer,
    private position: number,
    private readonly end: number,
  ) {}

  get done(): boolean {
    return this.position >= this.end;
  }

  private fail(problem: string): never {
    throw new ProtobufDecodeError(`${problem} at byte ${this.position}`);
  }

  /** Moves past `length` bytes and returns where they start. */
  private take(length: number): number {
    if (length > this.end - this.position) {
      this.fail("the data ends in the middle of a field");
    }
    const start = this.position;
    this.position += length;
    return start;
  }

  /** A varint's 64 bits, unsigned. */
  private varint(): bigint {
    let value = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      const byte = this.buffer[this.take(1)] as number;
      value |= BigInt(byte & 0x7f) << shift;
      if (byte < 0x80) {
        return BigInt.asUintN(64, value);
      }
    }
    return this.fail("a varint is longer than 10 bytes");
  }

  /**
   * A varint as a number, for tags and lengths. Exact up to 2^53, far past
   * any valid one. No BigInt: there are two of these per field.
   */
  private size(): number {
    let value = 0;
    let unit = 1;
    for (let count = 0; count < 10; count += 1) {
      const byte = this.buffer[this.take(1)] as number;
      value += (byte & 0x7f) * unit;
      if (byte < 0x80) {
        return value;
      }
      unit *= 0x80;
    }
    return this.fail("a varint is longer than 10 bytes");
  }

  tag(): { field: number; wireType: number } {
    const tag = this.size();
    const field = Math.floor(tag / 8);
    if (field === 0 || tag > 0xffff_ffff) {
      this.fail("invalid field number");
    }
    return { field, wireType: tag % 8 };
  }

  /** An int64, as the decimal string of proto3 JSON. */
  int64(): string {
    return BigInt.asIntN(64, this.varint()).toString();
  }

  /** An enum value: an int32. */
  enumValue(): number {
    return Number(BigInt.asIntN(32, this.varint()));
  }

  bool(): boolean {
    return this.varint() !== 0n;
  }

  /** A fixed64, as the decimal string of proto3 JSON. */
  fixed64(): string {
    return this.buffer.readBigUInt64LE(this.take(8)).toString();
  }

  fixed32(): number {
    return this.buffer.readUInt32LE(this.take(4));
  }

  /** A double; what JSON has no number for is the string proto3 JSON uses. */
  double(): number | string {
    const value = this.buffer.readDoubleLE(this.take(8));
    return Number.isFinite(value) ? value : String(value);
  }

  bytes(): Buffer {
    const length = this.size();
    const start = this.take(length);
    return this.buffer.subarray(start, start + length);
  }

  string(): string {
    const bytes = this.bytes();
    try {
      return utf8.decode(bytes);
    } catch {
      return this.fail("a string is not valid UTF-8, ending");
    }
  }

  /** A length-delimited message, as a reader over its bytes. */
  message(): Reader {
    const length = this.size();
    const start = this.take(length);
    return new Reader(this.buffer, start, start + length);
  }

  /** Moves past the value of a field that is not read. */
  skip(field: number, wireType: number): void {
    const groups: number[] = [];
    let current = { field, wireType };
    for (;;) {
      switch (current.wireType) {
        case VARINT:
          this.varint();
          break;
        case FIXED64:
          this.take(8);
          break;
        case LENGTH_DELIMITED:
          this.take(this.size());
          break;
        case FIXED32:
          this.take(4);
          break;
        case START_GROUP:
          if (groups.length >= MAX_GROUP_DEPTH) {
            this.fail("groups are nested too deep");
          }
          groups.push(current.field);
          break;
        case END_GROUP:
          if (groups.pop() !== current.field) {
            this.fail("a group ends that did not start");
          }
          break;
        default:
          this.fail(`unknown wire type ${current.wireType}`);
      }
      if (groups.length === 0) {
        return;
      }
      current = this.tag();
    }
  }
}

/** Reads a field's value if it has the field's wire type; false to skip it. */
type ReadField = (reader: Reader, field: number, wireType: number) => boolean;

function readFields(reader: Reader, readField: ReadField): void {
  while (!reader.done) {
    const { field, wireType } = reader.tag();
    if (!readField(reader, field, wireType)) {
      reader.skip(field, wireType);
    }
  }
}

/** An AnyValue in proto3 JSON: at most one of these is set. */
interface AnyValue {
  stringValue?: string;
  boolValue?: boolean;
  intValue?: string;
  doubleValue?: number | string;
  arrayValue?: { values: AnyValue[] };
  kvlistValue?: { values: KeyValue[] };
  bytesValue?: string;
}

interface KeyValue {
  key: string;
  value?: AnyValue;
}

interface Attributed {
  attributes: KeyValue[];
}

interface Event extends Attributed {
  name: string;
}

interface Span extends Attributed {
  traceId: string;
  spanId: string;
  parentSpanId: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  events: Event[];
  status?: { code: number; message: string };
  flags: number;
}

interface ScopeSpans {
  scope?: { name: string; version: string };
  spans: Span[];
}

interface ResourceSpans {
  resource?: Attributed;
  scopeSpans: ScopeSpans[];
}

export interface ExportTraceServiceRequest {
  resourceSpans: ResourceSpans[];
}

/** Makes `value` the only member of the oneof that is set. */
function setMember(into: AnyValue, value: AnyValue): true {
  for (const key of Object.keys(into) as Array<keyof AnyValue>) {
    delete into[key];
  }
  Object.assign(into, value);
  return true;
}

/**
 * Reads an AnyValue into `into`, where the last member of the oneof wins.
 * `depth` counts the arrays and lists around it, as in anyValue
 * (otlp-convert.ts), which empties those deeper than MAX_JSON_DEPTH so that
 * only their span is rejected. The ones it would empty are not read here
 * either, which keeps the recursion shallow.
 */
function readAnyValue(reader: Reader, into: AnyValue, depth: number): void {
  readFields(reader, (r, field, wireType) => {
    if (field === 2 && wireType === VARINT) return setMember(into, { boolValue: r.bool() });
    if (field === 3 && wireType === VARINT) return setMember(into, { intValue: r.int64() });
    if (field === 4 && wireType === FIXED64) return setMember(into, { doubleValue: r.double() });
    if (wireType !== LENGTH_DELIMITED) return false;
    if (field === 1) return setMember(into, { stringValue: r.string() });
    if (field === 7) return setMember(into, { bytesValue: r.bytes().toString("base64") });
    if (field === 5) {
      const values = into.arrayValue?.values ?? [];
      const list = r.message();
      if (depth < MAX_JSON_DEPTH) {
        readFields(list, (items, itemField, itemType) => {
          if (itemField !== 1 || itemType !== LENGTH_DELIMITED) return false;
          const item: AnyValue = {};
          readAnyValue(items.message(), item, depth + 1);
          values.push(item);
          return true;
        });
      }
      return setMember(into, { arrayValue: { values } });
    }
    if (field === 6) {
      const values = into.kvlistValue?.values ?? [];
      const list = r.message();
      if (depth < MAX_JSON_DEPTH) {
        readFields(list, (items, itemField, itemType) => {
          if (itemField !== 1 || itemType !== LENGTH_DELIMITED) return false;
          values.push(readKeyValue(items.message(), depth + 1));
          return true;
        });
      }
      return setMember(into, { kvlistValue: { values } });
    }
    return false;
  });
}

function readKeyValue(reader: Reader, depth = 0): KeyValue {
  const entry: KeyValue = { key: "" };
  readFields(reader, (r, field, wireType) => {
    if (wireType !== LENGTH_DELIMITED) return false;
    if (field === 1) {
      entry.key = r.string();
    } else if (field === 2) {
      entry.value ??= {};
      readAnyValue(r.message(), entry.value, depth);
    } else {
      return false;
    }
    return true;
  });
  return entry;
}

function readEvent(reader: Reader): Event {
  const event: Event = { name: "", attributes: [] };
  readFields(reader, (r, field, wireType) => {
    if (wireType !== LENGTH_DELIMITED) return false;
    if (field === 2) event.name = r.string();
    else if (field === 3) event.attributes.push(readKeyValue(r.message()));
    else return false;
    return true;
  });
  return event;
}

function readSpan(reader: Reader): Span {
  const span: Span = {
    traceId: "",
    spanId: "",
    parentSpanId: "",
    name: "",
    kind: 0,
    startTimeUnixNano: "0",
    endTimeUnixNano: "0",
    attributes: [],
    events: [],
    flags: 0,
  };
  readFields(reader, (r, field, wireType) => {
    if (field === 6 && wireType === VARINT) span.kind = r.enumValue();
    else if (field === 7 && wireType === FIXED64) span.startTimeUnixNano = r.fixed64();
    else if (field === 8 && wireType === FIXED64) span.endTimeUnixNano = r.fixed64();
    else if (field === 16 && wireType === FIXED32) span.flags = r.fixed32();
    else if (wireType !== LENGTH_DELIMITED) return false;
    else if (field === 1) span.traceId = r.bytes().toString("hex");
    else if (field === 2) span.spanId = r.bytes().toString("hex");
    else if (field === 4) span.parentSpanId = r.bytes().toString("hex");
    else if (field === 5) span.name = r.string();
    else if (field === 9) span.attributes.push(readKeyValue(r.message()));
    else if (field === 11) span.events.push(readEvent(r.message()));
    else if (field === 15) {
      const status = (span.status ??= { code: 0, message: "" });
      readFields(r.message(), (s, statusField, statusType) => {
        if (statusField === 2 && statusType === LENGTH_DELIMITED) status.message = s.string();
        else if (statusField === 3 && statusType === VARINT) status.code = s.enumValue();
        else return false;
        return true;
      });
    } else return false;
    return true;
  });
  return span;
}

function readScopeSpans(reader: Reader, budget: SpanBudget): ScopeSpans {
  const scopeSpans: ScopeSpans = { spans: [] };
  readFields(reader, (r, field, wireType) => {
    if (wireType !== LENGTH_DELIMITED) return false;
    if (field === 2) {
      if (budget.left === 0) {
        throw new TooManySpansError();
      }
      budget.left -= 1;
      scopeSpans.spans.push(readSpan(r.message()));
    } else if (field === 1) {
      const scope = (scopeSpans.scope ??= { name: "", version: "" });
      readFields(r.message(), (s, scopeField, scopeType) => {
        if (scopeType !== LENGTH_DELIMITED) return false;
        if (scopeField === 1) scope.name = s.string();
        else if (scopeField === 2) scope.version = s.string();
        else return false;
        return true;
      });
    } else return false;
    return true;
  });
  return scopeSpans;
}

function readResourceSpans(reader: Reader, budget: SpanBudget): ResourceSpans {
  const resourceSpans: ResourceSpans = { scopeSpans: [] };
  readFields(reader, (r, field, wireType) => {
    if (wireType !== LENGTH_DELIMITED) return false;
    if (field === 2) {
      resourceSpans.scopeSpans.push(readScopeSpans(r.message(), budget));
    } else if (field === 1) {
      const resource = (resourceSpans.resource ??= { attributes: [] });
      readFields(r.message(), (s, resourceField, resourceType) => {
        if (resourceField !== 1 || resourceType !== LENGTH_DELIMITED) return false;
        resource.attributes.push(readKeyValue(s.message()));
        return true;
      });
    } else return false;
    return true;
  });
  return resourceSpans;
}

/**
 * Decodes an ExportTraceServiceRequest; no bytes at all is an empty one.
 * Throws ProtobufDecodeError when the bytes are not a protobuf message, and
 * TooManySpansError at the first span past `maxSpans`, without reading on.
 */
export function decodeExportRequest(body: Buffer, maxSpans = Infinity): ExportTraceServiceRequest {
  const budget: SpanBudget = { left: maxSpans };
  const request: ExportTraceServiceRequest = { resourceSpans: [] };
  readFields(new Reader(body, 0, body.length), (r, field, wireType) => {
    if (field !== 1 || wireType !== LENGTH_DELIMITED) return false;
    request.resourceSpans.push(readResourceSpans(r.message(), budget));
    return true;
  });
  return request;
}

/** A non-negative whole number as a varint. */
function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  let rest = value;
  while (rest >= 0x80) {
    bytes.push((rest % 0x80) | 0x80);
    rest = Math.floor(rest / 0x80);
  }
  bytes.push(rest);
  return Buffer.from(bytes);
}

function encodeInt(field: number, value: number): Buffer {
  return Buffer.concat([encodeVarint(field * 8 + VARINT), encodeVarint(value)]);
}

function encodeBytes(field: number, value: Buffer): Buffer {
  return Buffer.concat([encodeVarint(field * 8 + LENGTH_DELIMITED), encodeVarint(value.length), value]);
}

/** A google.rpc.Status. */
export function encodeStatus(status: { code: number; message: string }): Buffer {
  return Buffer.concat([encodeInt(1, status.code), encodeBytes(2, Buffer.from(status.message, "utf8"))]);
}

/** An ExportTraceServiceResponse; with nothing rejected, no bytes. */
export function encodeExportResponse(partialSuccess?: { rejectedSpans: number; errorMessage: string }): Buffer {
  if (partialSuccess === undefined) {
    return Buffer.alloc(0);
  }
  const message = Buffer.concat([
    encodeInt(1, partialSuccess.rejectedSpans),
    encodeBytes(2, Buffer.from(partialSuccess.errorMessage, "utf8")),
  ]);
  return encodeBytes(1, message);
}
