"""Runs the weather agent once and sends its trace to the AgentTrace server.

    python main.py

Reads AGENTTRACE_API_KEY and AGENTTRACE_BASE_URL (default http://localhost:4000), from the shell or
the repository's root .env. Prints the trace ID to pass to replay.py.
"""

from __future__ import annotations

import sys

from config import base_url, load_root_env
from weather_agent import FakeOpenAI, run_agent

from agenttrace import AgentTrace


def main() -> int:
    load_root_env()
    at = AgentTrace()  # reads AGENTTRACE_API_KEY and AGENTTRACE_BASE_URL
    result = run_agent(at, FakeOpenAI().client())
    # A short script must wait for its spans to be sent before it exits.
    at.shutdown(10)

    print(f"Answer: {result['answer']}")
    trace_id = result["trace_id"]
    if set(trace_id) == {"0"}:
        print(
            "\nNothing was recorded: AGENTTRACE_API_KEY is not set. Create a key with\n"
            '  npm run keys:create -- --project "python-weather-agent"\n'
            "and put it in the repository's .env as AGENTTRACE_API_KEY=<key>."
        )
        return 0

    stats = at.stats()
    print(f"Trace ID: {trace_id} ({stats.exported_spans} spans sent, {stats.dropped_spans} dropped)")
    print("\nReplay it from the failed get_weather call, with the weather API fixed:")
    print(f"  python replay.py {trace_id}")
    print("\nOr open it in the web UI:")
    print(f"  {base_url()}/traces/{trace_id}")
    return 0 if stats.dropped_spans == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
