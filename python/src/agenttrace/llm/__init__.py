"""Wrappers that record OpenAI and Anthropic client calls as llm spans."""

from ._anthropic import wrap_anthropic
from ._openai import wrap_openai

__all__ = ["wrap_anthropic", "wrap_openai"]
