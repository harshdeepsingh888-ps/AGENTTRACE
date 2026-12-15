# @agenttrace/cli

The command line for [AgentTrace](https://github.com/harshdeepsingh888-ps/AGENTTRACE):
- download a recorded trace as a cassette file;
- print a cassette as a tree of spans.

It runs on Node 20 or later and has no dependencies.

```bash
npm install --save-dev @agenttrace/cli
```

> **Warning:** This package is not on npm yet. The `@agenttrace/cli` there now belongs to an **unrelated** project
> with the same name. Until this one is published, use it from a clone of the repository.

## Commands

```bash
agenttrace pull <traceId> [-o <file>]
agenttrace inspect <file>
agenttrace --help
```

### pull

`pull` downloads `GET /v1/traces/<traceId>/cassette`. It writes the file to:

```text
.agenttrace/cassettes/<root span name>-<first 8 characters of the trace id>.cassette.json
```

Use `-o` to name another file. The file is pretty JSON with LF line
endings, ready to commit and to replay with `cassetteTest` from
`@agenttrace/sdk/testing`.

### inspect

```text
$ agenttrace inspect test/cassettes/weather.cassette.json
Trace 4bf92f3577b34da6a3ce929d0e0e4736  weather-agent  ok  4 spans  1500 ms
`- agent  weather-agent  ok
   |- llm  chat (gpt-4o-mini)  ok  120 in / 30 out tokens
   |- tool  get_weather  error
   `- llm  chat (gpt-4o-mini)  ok  160 in / 20 out tokens
```

## Environment

| Variable | Meaning |
| --- | --- |
| `AGENTTRACE_BASE_URL` | The AgentTrace server. Default `http://localhost:4000` |
| `AGENTTRACE_API_KEY` | An API key of the trace's project. Required by `pull` |

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Done |
| `1` | The command failed. The message says why: 401 (wrong key), 404 (no such trace in the key's project), 409 (the trace is incomplete or cannot be replayed), an unreachable server, or a file that is not a cassette |
| `2` | Wrong arguments, or `AGENTTRACE_API_KEY` is not set |

## License

MIT
