"""Lazy Kokoro ONNX synthesis with English voices and weighted blends."""

from __future__ import annotations

import asyncio
import re
from pathlib import Path
from typing import TYPE_CHECKING

import numpy as np

from . import _run_serialized
from .audio import float32_to_wav

if TYPE_CHECKING:
    from kokoro_onnx import Kokoro

_ACCENTS = {"a": "American", "b": "British"}
_LANGUAGES = {"a": "en-us", "b": "en-gb"}
_GENDERS = {"f": "female", "m": "male"}
DEFAULT_MALE_BLEND = "am_michael:55,bm_george:30,bm_lewis:15"
DEFAULT_FEMALE_BLEND = "af_heart:50,bf_emma:35,af_nova:15"
_PRESET_BLENDS = (
    {"id": DEFAULT_MALE_BLEND, "name": "GXBrain Male", "accent": "Blended", "gender": "male"},
    {"id": DEFAULT_FEMALE_BLEND, "name": "GXBrain Female", "accent": "Blended", "gender": "female"},
)
_FAVORITES = (
    "bm_george", "af_heart", "am_michael", "bf_emma", "bm_lewis", "af_nova", "af_sky", "bm_daniel",
)
_FALLBACK_VOICES = _FAVORITES + (
    "af_alloy", "af_aoede", "af_bella", "af_jessica", "af_kore", "af_nicole", "af_river",
    "af_sarah", "am_adam", "am_echo", "am_eric", "am_fenrir", "am_liam", "am_onyx",
    "am_puck", "am_santa", "bf_alice", "bf_isabella", "bf_lily", "bm_fable",
)
_FAVORITE_ORDER = {voice: index for index, voice in enumerate(_FAVORITES)}
_ENGLISH_VOICE = re.compile(r"[ab][fm]_.+")


def parse_voice_mix(spec: str, known: set[str]) -> list[tuple[str, float]]:
    """Return up to five known voices, heaviest first, with duplicate weights added."""
    weights: dict[str, float] = {}
    for item in spec.split(","):
        voice, _, weight = item.partition(":")
        voice = voice.strip()
        try:
            amount = float(weight) if weight.strip() else 1.0
        except ValueError:
            continue
        if voice in known and 0 < amount < 1e6:
            weights[voice] = weights.get(voice, 0.0) + amount
    return sorted(weights.items(), key=lambda entry: -entry[1])[:5]


def clean_speech_text(text: str) -> str:
    """Keep the readable text from common Markdown constructs."""
    text = re.sub(r"(?m)^[ \t]*(?:`{3,}|~{3,})[^\n]*$", "", text)
    text = re.sub(r"(?m)^[ \t]{0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$", r"\1", text)
    text = re.sub(r"(?m)^[ \t]{0,3}(?:=+|-{2,})[ \t]*$", "", text)
    text = re.sub(r"!?\[([^\]\n]+)\]\((?:[^()\n]|\([^()\n]*\))*\)", r"\1", text)
    for _ in range(2):
        text = re.sub(r"(\*{1,3})(?=\S)(.+?)(?<=[^\s*])\1", r"\2", text)
        text = re.sub(r"(?<!\w)(_{1,3})(?=\S)(.+?)(?<=[^\s_])\1(?![^\W_])", r"\2", text)
    return " ".join(text.replace("`", "").split())


class KokoroTTS:
    def __init__(self, model_dir: Path, default_voice: str = DEFAULT_MALE_BLEND, threads: int = 4):
        int8_path = model_dir / "kokoro-v1.0.int8.onnx"
        fp32_path = model_dir / "kokoro-v1.0.onnx"
        self.model_path = int8_path if int8_path.is_file() else fp32_path
        self._model_dir = model_dir
        self.voices_path = model_dir / "voices-v1.0.bin"
        self.default_voice = default_voice
        self.threads = max(1, int(threads))
        self._kokoro: Kokoro | None = None
        self._load_lock = asyncio.Lock()
        self._inference_lock = asyncio.Lock()

    def _resolve_model_path(self) -> Path:
        int8_path = self._model_dir / "kokoro-v1.0.int8.onnx"
        if int8_path.is_file():
            self.model_path = int8_path
        return self.model_path

    def model_files_present(self) -> bool:
        return self._resolve_model_path().is_file() and self.voices_path.is_file()

    def is_ready(self) -> bool:
        return self._kokoro is not None

    def _load(self) -> None:
        if self._kokoro is None:
            from kokoro_onnx import Kokoro
            model_path = self._resolve_model_path()
            kokoro = Kokoro(str(model_path), str(self.voices_path))
            try:
                import onnxruntime as ort
                opts = ort.SessionOptions()
                opts.intra_op_num_threads = self.threads
                opts.inter_op_num_threads = 1
                opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
                kokoro.sess = ort.InferenceSession(
                    str(model_path), sess_options=opts, providers=["CPUExecutionProvider"],
                )
            except Exception:
                pass
            self._kokoro = kokoro
            try:
                self._synthesize("Hi.", self.default_voice, 1.0)
            except Exception:
                pass

    async def ensure_loaded(self) -> None:
        if not self.is_ready():
            await _run_serialized(self._load_lock, self._load)

    def list_voices(self) -> list[dict]:
        kokoro = self._kokoro
        ids = kokoro.get_voices() if kokoro is not None else _FALLBACK_VOICES
        known = {voice for voice in ids if _ENGLISH_VOICE.fullmatch(voice)}
        presets = [
            preset.copy()
            for preset in _PRESET_BLENDS
            if all(part.partition(":")[0].strip() in known for part in preset["id"].split(","))
        ]
        voices = [
            {
                "id": voice,
                "name": voice[3:].replace("_", " ").title(),
                "accent": _ACCENTS[voice[0]],
                "gender": _GENDERS[voice[1]],
            }
            for voice in ids if _ENGLISH_VOICE.fullmatch(voice)
        ]
        ordered = sorted(voices, key=lambda voice: (
            _FAVORITE_ORDER.get(voice["id"], len(_FAVORITE_ORDER)), voice["accent"], voice["name"], voice["id"],
        ))
        return presets + ordered

    def _synthesize(self, text: str, voice: str, speed: float) -> bytes:
        kokoro = self._kokoro
        assert kokoro is not None
        known = {voice_id for voice_id in kokoro.get_voices() if _ENGLISH_VOICE.fullmatch(voice_id)}
        mix = parse_voice_mix(voice, known) or parse_voice_mix(self.default_voice, known)
        if not mix:
            if not known:
                raise ValueError("Kokoro has no English voices")
            mix = [(min(known), 1.0)]
        primary = mix[0][0]
        style: str | np.ndarray = primary
        if len(mix) > 1:
            total = sum(weight for _, weight in mix)
            style = sum(kokoro.get_voice_style(voice_id) * (weight / total) for voice_id, weight in mix)

        samples, _ = kokoro.create(text, voice=style, speed=speed, lang=_LANGUAGES[primary[0]])
        return float32_to_wav(samples)

    async def synthesize(self, text: str, voice: str | None = None, speed: float = 1.0) -> bytes:
        text = clean_speech_text(text)[:1500].rstrip()
        if not text:
            raise ValueError("Speech text is empty")
        speed = min(1.6, max(0.6, speed))
        await self.ensure_loaded()
        return await _run_serialized(self._inference_lock, self._synthesize, text, voice or self.default_voice, speed)
