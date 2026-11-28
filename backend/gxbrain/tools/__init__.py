"""GXBrain's shared tool registry."""
import asyncio

from .fol import FolClient, fol_tools
from .lights import ClientLights, LightsController, lights_tool
from .memory import ConversationLog, FactsStore, memory_tools
from .registry import MAX_RESULT_CHARS, TOOL_TIMEOUT_S, Tier, Tool, ToolError, ToolRegistry
from .search import SearchClient, search_tools

__all__ = [
    "ConversationLog", "FactsStore", "FolClient", "LightsController", "SearchClient",
    "Tier", "Tool", "ToolError", "ToolRegistry", "build_tool_registry",
]


def build_tool_registry(lights: LightsController | ClientLights, fol: FolClient, search: SearchClient,
                        memory_log: ConversationLog | None, facts: FactsStore | None) -> ToolRegistry:
    registry = ToolRegistry()
    # E2EE turns still advertise the memory schemas and handle those calls inside the agent.
    for tool in [lights_tool(lights), *fol_tools(fol), *search_tools(search),
                 *memory_tools(memory_log, facts)]:
        registry.register(tool)
    return registry


async def execute_private_tool(registry: ToolRegistry, name: str, arguments: dict) -> tuple[bool, str]:
    """Run a tool without logging exceptions that can contain private tool data."""
    try:
        tool = registry.get(name)
        if tool is None:
            return False, "Unknown tool."
        async with asyncio.timeout(TOOL_TIMEOUT_S):
            result = await tool.run(arguments)
    except ToolError as exc:
        return False, str(exc)[:MAX_RESULT_CHARS]
    except TimeoutError:
        return False, "The tool timed out."
    except Exception:
        return False, "The tool couldn't complete the request."
    if not isinstance(result, str):
        return False, "The tool returned an invalid result."
    if len(result) > MAX_RESULT_CHARS:
        result = result[:MAX_RESULT_CHARS - 1] + "…"
    return True, result
