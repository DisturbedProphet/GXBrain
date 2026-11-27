"""Tool definitions and execution shared by the agent and HTTP handlers."""
from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from enum import Enum

TOOL_TIMEOUT_S = 25.0
MAX_RESULT_CHARS = 6000
_log = logging.getLogger(__name__)


class Tier(Enum):
    READ = "read"
    ACT = "act"


class ToolError(Exception):
    """A tool failure safe to report to the caller."""


@dataclass
class Tool:
    name: str
    description: str
    parameters: dict
    tier: Tier
    run: Callable[[dict], Awaitable[str]]


def object_schema(properties: dict, *required: str) -> dict:
    return {
        "type": "object", "properties": properties, "required": list(required),
        "additionalProperties": False,
    }


class ToolRegistry:
    def __init__(self) -> None:
        self._tools: dict[str, Tool] = {}

    def register(self, tool: Tool) -> None:
        if tool.name in self._tools:
            raise ValueError(f"Tool already registered: {tool.name}")
        self._tools[tool.name] = tool

    def get(self, name: str) -> Tool | None:
        return self._tools.get(name)

    def all(self) -> list[Tool]:
        return list(self._tools.values())

    def openai_schemas(self) -> list[dict]:
        return [{"type": "function", "function": {
            "name": tool.name, "description": tool.description, "parameters": tool.parameters,
        }} for tool in self.all()]

    async def execute(self, name: str, arguments: dict) -> tuple[bool, str]:
        tool = self.get(name)
        if tool is None:
            return False, f"Unknown tool: {name[:100]}"
        if not isinstance(arguments, dict):
            return False, "Tool arguments must be an object."
        try:
            async with asyncio.timeout(TOOL_TIMEOUT_S):
                result = await tool.run(arguments)
            if not isinstance(result, str):
                raise TypeError("Tools must return text")
        except ToolError as exc:
            return False, str(exc)[:MAX_RESULT_CHARS]
        except TimeoutError:
            return False, f"The {name} tool timed out."
        except Exception:
            _log.exception("Tool %s failed", name)
            return False, f"The {name} tool couldn't complete the request."
        if len(result) > MAX_RESULT_CHARS:
            return True, result[:MAX_RESULT_CHARS - 1] + "…"
        return True, result
