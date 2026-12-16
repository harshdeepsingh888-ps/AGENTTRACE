import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

import { readCassette, renderTree, slug } from "./cassette";

declare const CLI_VERSION: string | undefined;
const VERSION = typeof CLI_VERSION === "string" ? CLI_VERSION : "0.0.0";

const DEFAULT_BASE_URL = "http://127.0.0.1:4000"; // not localhost: see the SDK's options.ts
const TRACE_ID = /^[0-9a-f]{32}$/;

/** Exit codes: 0 done, 1 the command failed, 2 it was called wrongly. */
const OK = 0;
const FAILED = 1;
const USAGE = 2;

const HELP = `reincarn8: work with Reincarn8 traces from the command line

Usage:
  reincarn8 pull <traceId> [-o <file>]   Download a trace as a cassette file
  reincarn8 inspect <file>               Print a cassette as a tree of spans
  reincarn8 --help | --version

pull writes .reincarn8/cassettes/<name>-<first 8 of the trace id>.cassette.json
unless -o names another file. It reads:
  REINCARN8_BASE_URL   the server (default ${DEFAULT_BASE_URL})
  REINCARN8_API_KEY    an API key of the trace's project (required)

Exit codes: 0 done, 1 the command failed, 2 wrong arguments or setup.
`;

class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
  ) {
    super(message);
  }
}

function serverMessage(body: unknown): string | undefined {
  if (typeof body === "object" && body !== null && "error" in body) {
    const error = (body as { error: unknown }).error;
    if (typeof error === "object" && error !== null && "message" in error) {
      const message = (error as { message: unknown }).message;
      return typeof message === "string" ? message : undefined;
    }
  }
  return undefined;
}

function serverCode(body: unknown): string | undefined {
  if (typeof body === "object" && body !== null && "error" in body) {
    const error = (body as { error: unknown }).error;
    if (typeof error === "object" && error !== null && "code" in error) {
      const code = (error as { code: unknown }).code;
      return typeof code === "string" ? code : undefined;
    }
  }
  return undefined;
}

async function pull(args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  const { values, positionals } = parseArgs({
    args,
    options: { output: { type: "string", short: "o" } },
    allowPositionals: true,
  });
  if (positionals.length !== 1) {
    throw new CliError("pull takes one trace id: reincarn8 pull <traceId> [-o <file>]", USAGE);
  }
  const traceId = (positionals[0] ?? "").toLowerCase();
  if (!TRACE_ID.test(traceId)) {
    throw new CliError(`${JSON.stringify(positionals[0])} is not a trace id (32 hex characters)`, USAGE);
  }
  const apiKey = env.REINCARN8_API_KEY?.trim();
  if (apiKey === undefined || apiKey === "") {
    throw new CliError("REINCARN8_API_KEY is not set. Create a key with npm run keys:create and set it.", USAGE);
  }
  const baseUrl = (env.REINCARN8_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "");

  let response: Response;
  try {
    response = await fetch(`${baseUrl}/v1/traces/${traceId}/cassette`, {
      headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
    });
  } catch (error) {
    const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : "";
    throw new CliError(`Could not reach the Reincarn8 server at ${baseUrl}${cause}. Is it running? (REINCARN8_BASE_URL)`, FAILED);
  }
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  if (!response.ok) {
    const message = serverMessage(body);
    switch (response.status) {
      case 401:
        throw new CliError(`The server refused the API key (401). Check REINCARN8_API_KEY.${message ? ` ${message}` : ""}`, FAILED);
      case 404:
        throw new CliError(`Trace ${traceId} was not found (404) in this key's project.`, FAILED);
      case 409:
        throw new CliError(
          `Trace ${traceId} cannot be downloaded as a cassette (409${serverCode(body) ? ` ${serverCode(body)}` : ""}): ${message ?? "the server gave no reason"}`,
          FAILED,
        );
      default:
        throw new CliError(`The server answered ${response.status}${message ? `: ${message}` : ""}`, FAILED);
    }
  }
  const cassette = readCassette(body);
  if (typeof cassette === "string") {
    throw new CliError(`The server's answer is not a cassette: ${cassette}`, FAILED);
  }

  const file = values.output ?? path.join(".reincarn8", "cassettes", `${slug(cassette.trace.name)}-${traceId.slice(0, 8)}.cassette.json`);
  try {
    await mkdir(path.dirname(path.resolve(file)), { recursive: true });
    await writeFile(file, `${JSON.stringify(body, null, 2)}\n`, "utf8");
  } catch (error) {
    throw new CliError(`Could not write ${file}: ${error instanceof Error ? error.message : String(error)}`, FAILED);
  }
  return `Saved trace ${traceId} (${cassette.spans.length} span${cassette.spans.length === 1 ? "" : "s"}) to ${file}`;
}

async function inspect(args: string[]): Promise<string> {
  const { positionals } = parseArgs({ args, options: {}, allowPositionals: true });
  if (positionals.length !== 1) {
    throw new CliError("inspect takes one file: reincarn8 inspect <file>", USAGE);
  }
  const file = positionals[0] ?? "";
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    throw new CliError(`Could not read ${file}: ${error instanceof Error ? error.message : String(error)}`, FAILED);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new CliError(`${file} is not JSON: ${error instanceof Error ? error.message : String(error)}`, FAILED);
  }
  const cassette = readCassette(value);
  if (typeof cassette === "string") {
    throw new CliError(`${file}: ${cassette}`, FAILED);
  }
  return renderTree(cassette).join("\n");
}

export async function main(argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const [command, ...rest] = argv;
  try {
    if (command === undefined || command === "--help" || command === "-h" || command === "help") {
      process.stdout.write(HELP);
      return command === undefined ? USAGE : OK;
    }
    if (command === "--version" || command === "-v") {
      process.stdout.write(`${VERSION}\n`);
      return OK;
    }
    if (command === "pull") {
      console.log(await pull(rest, env));
      return OK;
    }
    if (command === "inspect") {
      console.log(await inspect(rest));
      return OK;
    }
    throw new CliError(`Unknown command ${JSON.stringify(command)}. Run reincarn8 --help.`, USAGE);
  } catch (error) {
    if (error instanceof CliError) {
      console.error(`reincarn8: ${error.message}`);
      return error.exitCode;
    }
    // parseArgs: an unknown option or a missing value.
    if (error instanceof TypeError && "code" in error && typeof error.code === "string" && error.code.startsWith("ERR_PARSE_ARGS")) {
      console.error(`reincarn8: ${error.message}`);
      return USAGE;
    }
    console.error(`reincarn8: ${error instanceof Error ? error.message : String(error)}`);
    return FAILED;
  }
}

void main(process.argv.slice(2), process.env).then((code) => {
  process.exitCode = code;
});
