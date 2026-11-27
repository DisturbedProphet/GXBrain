"""Local speech synthesis and recognition engines."""

import asyncio
from collections.abc import Callable
from typing import TypeVar

_Result = TypeVar("_Result")


async def _run_serialized(lock: asyncio.Lock, work: Callable[..., _Result], *args: object) -> _Result:
    async def run() -> _Result:
        async with lock:
            return await asyncio.to_thread(work, *args)

    task = asyncio.create_task(run())
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        # A cancelled request cannot interrupt native inference. Keep its lock until it exits.
        task.add_done_callback(lambda done: None if done.cancelled() else done.exception())
        raise
