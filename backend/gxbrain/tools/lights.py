"""KeepSmile controls, remembered light state, and named scenes."""
from __future__ import annotations

import asyncio
import json
import re
from collections.abc import Callable
from dataclasses import asdict, dataclass, replace
from datetime import datetime
from pathlib import Path

from . import keepsmile as k
from .registry import Tier, Tool, ToolError, object_schema

COLOURS = {
    "red": (255, 0, 0), "orange": (255, 100, 0), "yellow": (255, 210, 0),
    "green": (0, 255, 0), "cyan": (0, 255, 255), "blue": (0, 0, 255),
    "purple": (160, 32, 240), "pink": (255, 60, 150), "white": (255, 255, 255),
    "warm white": (255, 180, 110), "ice": (186, 230, 253),
}
ACTIONS = ["on", "off", "colour", "brightness", "mode", "scene", "save_scene"]
TEMPO = 4


@dataclass(frozen=True)
class LightState:
    on: bool = False
    rgb: tuple[int, int, int] = COLOURS["white"]
    brightness: int = 60
    mode: str = "solid"
    active_scene: str | None = None

    def snapshot(self) -> dict:
        return {**asdict(self), "rgb": list(self.rgb), "hex": "#%02x%02x%02x" % self.rgb}


DEFAULT_SCENES = {
    "focus": LightState(True, COLOURS["white"], 100),
    "relax": LightState(True, COLOURS["warm white"], 40),
    "movie": LightState(True, COLOURS["blue"], 15),
    "night": LightState(True, COLOURS["orange"], 5),
    "ice": LightState(True, (125, 211, 252), 70),
}


def parse_colour(value: str) -> tuple[int, int, int]:
    name = " ".join(value.lower().split())
    if name in COLOURS:
        return COLOURS[name]
    if re.fullmatch(r"#?[0-9a-f]{6}", name):
        code = name.removeprefix("#")
        return tuple(int(code[i:i + 2], 16) for i in (0, 2, 4))
    raise ToolError("Use a colour name or a six-digit hex colour.")


def _string(args: dict, key: str, question: str) -> str:
    value = args.get(key)
    if not isinstance(value, str) or not value.strip():
        raise ToolError(question)
    return value.strip()


def _brightness(value: object) -> int:
    if type(value) is not int or not 1 <= value <= 100:
        raise ToolError("Brightness must be an integer from 1 to 100.")
    return value


def parse_light_state(data: dict) -> LightState:
    rgb = data.get("rgb", LightState.rgb)
    if (not isinstance(rgb, (list, tuple)) or len(rgb) != 3
            or any(type(value) is not int or not 0 <= value <= 255 for value in rgb)):
        raise ToolError("RGB must contain three integers from 0 to 255.")
    mode = data.get("mode", "solid")
    if not isinstance(mode, str) or mode not in k.MODES:
        raise ToolError("Choose a valid lights mode.")
    on, scene = data.get("on", False), data.get("active_scene")
    if type(on) is not bool or (scene is not None and not isinstance(scene, str)):
        raise ToolError("Invalid lights state.")
    return LightState(on, tuple(rgb), _brightness(data.get("brightness", 60)), mode, scene)


def parse_light_scenes(data: dict) -> dict[str, LightState]:
    scenes = {}
    for name, scene in data.items():
        if not name.strip() or not isinstance(scene, dict):
            raise ToolError("Invalid light scene.")
        scenes[name.strip().lower()] = replace(parse_light_state(scene), on=True)
    return scenes


def light_snapshot(state: LightState, scenes: dict[str, LightState]) -> dict:
    return {
        "state": state.snapshot(),
        "scenes": {name: replace(scene, active_scene=name).snapshot()
                   for name, scene in scenes.items()},
        "modes": list(k.MODES),
        "colours": [{"name": name, "hex": "#%02x%02x%02x" % rgb}
                    for name, rgb in COLOURS.items()],
    }


def _frames(current: LightState, new: LightState) -> list[bytes]:
    if not new.on:
        return [k.OFF]
    if new.mode != "solid":
        return [k.ON, k.mode(k.MODES[new.mode], TEMPO)]
    reset = [k.MODE_RESET] if current.mode != "solid" else []
    return [k.ON, *reset, k.color(*new.rgb, new.brightness)]


def _change(args: dict, scenes: dict[str, LightState | dict]) -> tuple[dict, str]:
    action = args.get("action")
    if action == "on":
        return {"on": True}, "The lights are on."
    if action == "off":
        return {"on": False}, "The lights are off."
    if action == "colour":
        rgb = parse_colour(_string(args, "colour", "Which colour?"))
        change = {"on": True, "rgb": rgb, "mode": "solid", "active_scene": None}
        if "brightness" in args:
            change["brightness"] = _brightness(args["brightness"])
        name = next((name for name, value in COLOURS.items() if value == rgb), "#%02x%02x%02x" % rgb)
        return change, f"The lights are now {name}."
    if action == "brightness":
        level = _brightness(args.get("brightness"))
        return {"on": True, "brightness": level, "mode": "solid", "active_scene": None}, (
            f"The lights are at {level} percent."
        )
    if action == "mode":
        mode = _string(args, "mode", "Which mode?").lower()
        if mode not in k.MODES:
            raise ToolError("Choose one of these modes: " + ", ".join(k.MODES))
        return {"on": True, "mode": mode, "active_scene": None}, f"The lights are on {mode}."
    if action == "scene":
        name = _string(args, "scene", "Which scene?").lower()
        scene = scenes.get(name)
        if isinstance(scene, dict):
            scene = replace(parse_light_state(scene), on=True)
        if scene is None:
            raise ToolError(f"There's no scene called {name}.")
        return {**asdict(scene), "active_scene": name}, f"The lights are set to {name}."
    raise ToolError("Choose a valid lights action.")


def build_light_action(
    args: dict, current_state: LightState | dict, scenes: dict[str, LightState | dict],
    clock: Callable[[], datetime] = datetime.now,
) -> tuple[str, LightState, list[str], tuple[str, dict] | None]:
    if isinstance(current_state, dict):
        current_state = parse_light_state(current_state)
    if args.get("action") == "save_scene":
        name = _string(args, "scene", "Which scene?").lower()
        state = current_state.snapshot()
        scene = {key: state[key] for key in ("rgb", "hex", "brightness", "mode")}
        return f"Saved the scene {name}.", current_state, [], (name, scene)
    change, spoken_result = _change(args, {**DEFAULT_SCENES, **scenes})
    next_state = replace(current_state, **change)
    frames = [*k.handshake(clock()), *_frames(current_state, next_state)]
    return spoken_result, next_state, [frame.hex() for frame in frames], None


class LightsController:
    def __init__(self, strip: k.KeepSmileStrip | str, scenes_file: Path | None,
                 clock: Callable[[], datetime] = datetime.now):
        self.strip = k.KeepSmileStrip(strip) if isinstance(strip, str) else strip
        self._scenes_file = Path(scenes_file) if scenes_file is not None else None
        self._clock = clock
        self.state = LightState()
        self._lock = asyncio.Lock()
        self._latest = 0

    @property
    def address(self) -> str:
        return self.strip.address

    def _saved_scenes(self) -> dict[str, LightState]:
        if self._scenes_file is None:
            return {}
        try:
            raw = json.loads(self._scenes_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        if not isinstance(raw, dict):
            return {}
        saved = {}
        for name, scene in raw.items():
            try:
                rgb = tuple(scene["rgb"])
                brightness = _brightness(scene["brightness"])
                mode = scene["mode"]
                if (len(rgb) == 3 and all(type(v) is int and 0 <= v <= 255 for v in rgb)
                        and mode in k.MODES):
                    saved[name] = LightState(True, rgb, brightness, mode)
            except (KeyError, TypeError, ToolError):
                continue
        return saved

    def _scenes(self) -> dict[str, LightState]:
        return {**DEFAULT_SCENES, **self._saved_scenes()}

    def snapshot(self) -> dict:
        return light_snapshot(self.state, self._scenes())

    def _save(self, name: str) -> None:
        path = self._scenes_file
        if path is None:
            raise ToolError("Save the scene in your encrypted vault.")
        saved = {**self._saved_scenes(), name: self.state}
        data = {key: {"rgb": state.rgb, "brightness": state.brightness, "mode": state.mode}
                for key, state in saved.items()}
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            temporary = path.with_suffix(".tmp")
            temporary.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
            temporary.replace(path)
        except OSError as exc:
            raise ToolError("The scene couldn't be saved.") from exc

    async def execute(self, args: dict) -> str:
        if args.get("action") == "save_scene":
            name = _string(args, "scene", "Which scene?").lower()
            async with self._lock:
                self._save(name)
            return f"Saved the scene {name}."
        scenes = self._scenes() if args.get("action") == "scene" else DEFAULT_SCENES
        change, message = _change(args, scenes)
        self._latest += 1
        request = self._latest
        async with self._lock:
            if request != self._latest:
                return "A newer lights command superseded this one."
            new = replace(self.state, **change)
            await self.strip.send([*k.handshake(self._clock()), *_frames(self.state, new)])
            self.state = new
        return message

    async def send_ephemeral(self, frames_hex: list[str]) -> None:
        async with self._lock:
            await self.strip.send([bytes.fromhex(frame) for frame in frames_hex])


class ClientLights:
    def __init__(self, address: str):
        self.address = address

    def snapshot(self) -> dict:
        return light_snapshot(LightState(), DEFAULT_SCENES)

    async def execute(self, args: dict) -> str:
        raise ToolError("Client lights must be controlled from a paired device.")


def lights_tool(controller: LightsController | ClientLights) -> Tool:
    return Tool(
        "lights", "Control the lights or apply and save named scenes.",
        object_schema({
            "action": {"type": "string", "enum": ACTIONS},
            "colour": {"type": "string", "description": "Colour name or hex code."},
            "brightness": {"type": "integer", "minimum": 1, "maximum": 100},
            "mode": {"type": "string", "enum": list(k.MODES)},
            "scene": {"type": "string"},
        }, "action"),
        Tier.ACT, controller.execute,
    )
