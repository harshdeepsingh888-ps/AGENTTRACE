# agenttrace (Python)

The Python SDK for [AgentTrace](../README.md), a visual debugger for AI and LLM pipelines.
Zero runtime dependencies; Python 3.10+.

```python
from agenttrace import AgentTrace

at = AgentTrace()  # reads AGENTTRACE_API_KEY and AGENTTRACE_BASE_URL

@at.span(kind="tool")
def get_weather(city: str) -> dict:
    return {"city": city, "temp_c": 21}

with at.trace("weather agent", input={"question": "Weather in Paris?"}) as span:
    span.set_output(get_weather("Paris"))

at.flush()
```

Spans go to the server in the background; nothing the SDK does raises into your code.
