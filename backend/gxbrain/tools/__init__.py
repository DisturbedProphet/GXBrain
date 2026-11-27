"""GXBrain's shared tool registry."""
from .fol import FolClient, fol_tools
from .lights import LightsController, lights_tool
from .memory import ConversationLog, FactsStore, memory_tools
from .registry import Tier, Tool, ToolError, ToolRegistry
from .search import SearchClient, search_tools

__all__ = [
    "ConversationLog", "FactsStore", "FolClient", "LightsController", "SearchClient",
    "Tier", "Tool", "ToolError", "ToolRegistry", "build_tool_registry",
]


def build_tool_registry(lights: LightsController, fol: FolClient, search: SearchClient,
                        memory_log: ConversationLog, facts: FactsStore) -> ToolRegistry:
    registry = ToolRegistry()
    for tool in [lights_tool(lights), *fol_tools(fol), *search_tools(search),
                 *memory_tools(memory_log, facts)]:
        registry.register(tool)
    return registry
