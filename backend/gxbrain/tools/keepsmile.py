"""The KeepSmile KS03~ Bluetooth light strip, driven from the GX10 with bleak.

Frames are the strip's current "5A/5B" dialect, as Prism (Sources/Bridge.swift) sends
them. The box drops a link after a few seconds, so each command opens a connection,
runs the app's handshake, writes its frames and disconnects.
"""
from __future__ import annotations

import asyncio
from datetime import datetime

from .registry import ToolError

ON = bytes.fromhex("5BF000B5")
OFF = bytes.fromhex("5B0F00B5")
WAKE_Q = bytes.fromhex("FA0100EF")     # the app sends this first on every connect
STATE_Q = bytes.fromhex("5F0100F5")
MODE_RESET = bytes.fromhex("5A0A0F0305A5")   # stops a running effect
MODES = {"solid": 0, "fade": 1, "pulse": 2, "rainbow": 3, "strobe": 4, "flow": 5}
WRITE_UUID = "0000afd1-0000-1000-8000-00805f9b34fb"

UNREACHABLE = ("I couldn't reach the lights. They may be off, or Prism on the Mac may be "
               "holding them.")
NOT_INSTALLED = "The light controller isn't installed on the GX10."


def _byte(v: int) -> int:
    return max(0, min(255, int(v)))


def color(r: int, g: int, b: int, bri: int) -> bytes:
    return bytes([0x5A, 0x00, 0x01, _byte(r), _byte(g), _byte(b), 0x00,
                  max(1, min(100, int(bri))), 0x00, 0xA5])


def mode(model: int, tempo: int) -> bytes:
    """tempo is 1 (slow) to 8 (fast); the wire carries 8 - speed, speed 0..7."""
    speed = min(max(tempo - 1, 0), 7)
    return bytes([0x5A, 0x0A, 0xF0, model, 8 - speed, 0xA5])


def time_sync(now: datetime) -> bytes:
    dow = (now.weekday() + 1) % 7   # the app's map: Sunday 0, Monday 1 .. Saturday 6
    return bytes([0xA0, 0x00, now.year % 100, now.month, now.day, now.hour, now.minute,
                  now.second, dow, 0x00, 0x0A])


def handshake(now: datetime) -> list[bytes]:
    return [WAKE_Q, time_sync(now), STATE_Q]


class KeepSmileStrip:
    def __init__(self, address: str, write_uuid: str = WRITE_UUID,
                 connect_timeout_s: float = 5.0, gap_s: float = 0.03):
        self.address = address
        self._uuid = write_uuid
        self._timeout_s = connect_timeout_s
        self._gap_s = gap_s
        self._lock = asyncio.Lock()   # one command at a time: the box takes one link

    async def send(self, frames: list[bytes]) -> None:
        try:
            from bleak import BleakClient
        except ImportError as exc:
            raise ToolError(NOT_INSTALLED) from exc
        async with self._lock:
            client = None
            try:
                client = BleakClient(self.address, timeout=self._timeout_s)
                async with asyncio.timeout(self._timeout_s):
                    await client.connect()
                for frame in frames:
                    await client.write_gatt_char(self._uuid, frame, response=False)
                    await asyncio.sleep(self._gap_s)
            except (TimeoutError, OSError) as exc:
                raise ToolError(UNREACHABLE) from exc
            except Exception as exc:   # bleak's own errors, e.g. device not found
                if type(exc).__module__.startswith(("bleak", "dbus_fast")):
                    raise ToolError(UNREACHABLE) from exc
                raise
            finally:
                if client is not None:
                    try:
                        async with asyncio.timeout(self._timeout_s):
                            await client.disconnect()
                    except Exception:
                        pass
