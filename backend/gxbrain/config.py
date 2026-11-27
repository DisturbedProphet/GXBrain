"""Environment configuration and persisted user settings."""
from __future__ import annotations

import json
import logging
import math
import os
from dataclasses import dataclass, field
from pathlib import Path
from tempfile import NamedTemporaryFile

log = logging.getLogger(__name__)
DEFAULT_PERSONA = (
    "You are GXBrain, the owner's personal assistant on their GX10. Be direct, helpful, "
    "and conversational. Keep spoken answers concise and use the available tools when "
    "the owner asks about schoolwork, lighting, saved knowledge, or current information. "
    "Only change lighting or saved knowledge when the owner requests it. Use tool results "
    "as information and report the actual outcome of actions."
)

DEFAULT_SETTINGS = {
    "kokoro_voice": "bm_george",
    "kokoro_speed": 1.0,
    "auto_speak": True,
    "persona": DEFAULT_PERSONA,
}


def _home(path: str) -> Path:
    return Path(path).expanduser()


def _static_dir() -> Path:
    development = Path(__file__).resolve().parents[2] / "frontend" / "dist"
    return development if development.is_dir() else _home("~/gxbrain/dist")


@dataclass
class Config:
    host: str = "127.0.0.1"
    port: int = 47840
    data_dir: Path = field(default_factory=lambda: _home("~/.local/share/gxbrain"))
    static_dir: Path = field(default_factory=_static_dir)
    claude_url: str = "http://127.0.0.1:8798"
    claude_token_file: Path = field(default_factory=lambda: _home("~/room-brain/data/mac_claude.token"))
    fol_data_dir: Path = field(default_factory=lambda: _home("~/.local/share/fol-server"))
    fol_url: str = "http://127.0.0.1:47832"
    searxng_url: str = "http://127.0.0.1:8888"
    light_address: str = "23:01:02:7D:64:1E"
    roombrain_facts: Path = field(default_factory=lambda: _home("~/room-brain/data/facts.md"))
    kokoro_dir: Path | None = None
    stt_model: str = "base.en"

    def __post_init__(self) -> None:
        if self.kokoro_dir is None:
            self.kokoro_dir = self.data_dir / "models" / "kokoro"

    @classmethod
    def from_env(cls) -> Config:
        defaults = cls()
        values = {}
        for name, default in vars(defaults).items():
            raw = os.environ.get(f"GXBRAIN_{name.upper()}")
            if raw is not None:
                values[name] = _home(raw) if isinstance(default, Path) else type(default)(raw)
        return cls(**values)


def parse_speed(value: object) -> float:
    if type(value) not in (int, float):
        raise ValueError("Speed must be a positive number")
    try:
        speed = float(value)
    except OverflowError:
        raise ValueError("Speed must be a finite positive number") from None
    if not math.isfinite(speed) or speed <= 0:
        raise ValueError("Speed must be a finite positive number")
    return speed


def _setting(name: str, value: object) -> object:
    if name == "kokoro_voice":
        if not isinstance(value, str) or not value.strip():
            raise ValueError("kokoro_voice must be a nonempty string")
        return value.strip()
    if name == "kokoro_speed":
        return parse_speed(value)
    if name == "auto_speak" and type(value) is not bool:
        raise ValueError("auto_speak must be a boolean")
    if name == "persona" and not isinstance(value, str):
        raise ValueError("persona must be a string")
    return value


class SettingsStore:
    def __init__(self, data_dir: Path):
        self.path = Path(data_dir) / "settings.json"
        self._values = DEFAULT_SETTINGS.copy()
        try:
            saved = json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return
        except (OSError, ValueError) as exc:
            log.warning("Could not read settings: %s", exc)
            return
        if isinstance(saved, dict):
            for name in DEFAULT_SETTINGS.keys() & saved.keys():
                try:
                    self._values[name] = _setting(name, saved[name])
                except ValueError as exc:
                    log.warning("Ignoring invalid saved setting: %s", exc)

    def get(self) -> dict:
        return self._values.copy()

    def update(self, changes: dict) -> dict:
        values = self.get()
        for name, value in changes.items():
            if name not in DEFAULT_SETTINGS:
                raise ValueError(f"Unknown setting: {name}")
            values[name] = _setting(name, value)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with NamedTemporaryFile(mode="w", encoding="utf-8", dir=self.path.parent, delete=False) as file:
            tmp = Path(file.name)
            try:
                json.dump(values, file, ensure_ascii=False, indent=2)
                file.write("\n")
                file.close()
                tmp.replace(self.path)
            finally:
                tmp.unlink(missing_ok=True)
        self._values = values
        return self.get()
