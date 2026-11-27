"""Lazy Faster-Whisper transcription of English speech."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING

import numpy as np

from . import _run_serialized
from .audio import decode_audio_to_pcm16k

if TYPE_CHECKING:
    from faster_whisper import WhisperModel

_MIN_SAMPLES = 1600  # 100 ms at 16 kHz


class WhisperSTT:
    def __init__(self, model_name: str = "base.en", device: str = "cpu", compute_type: str = "int8", cpu_threads: int = 4):
        self.model_name = model_name
        self.device = device
        self.compute_type = compute_type
        self.cpu_threads = max(1, int(cpu_threads))
        self._model: WhisperModel | None = None
        self._load_lock = asyncio.Lock()

    def is_ready(self) -> bool:
        return self._model is not None

    def _load(self) -> None:
        if self._model is None:
            from faster_whisper import WhisperModel

            try:
                self._model = WhisperModel(
                    self.model_name, device=self.device, compute_type=self.compute_type,
                    cpu_threads=self.cpu_threads,
                )
            except TypeError:
                self._model = WhisperModel(self.model_name, device=self.device, compute_type=self.compute_type)

    async def ensure_loaded(self) -> None:
        if not self.is_ready():
            await _run_serialized(self._load_lock, self._load)

    def _transcribe(self, pcm: np.ndarray) -> str:
        model = self._model
        assert model is not None
        segments, _ = model.transcribe(
            pcm, language="en", beam_size=1, vad_filter=True,
            vad_parameters={"min_silence_duration_ms": 300},
        )
        # Faster-Whisper runs inference while the generator is consumed.
        return " ".join(text for segment in segments if (text := segment.text.strip()))

    async def transcribe(self, audio_bytes: bytes, content_type: str = "audio/webm") -> str:
        pcm = await decode_audio_to_pcm16k(audio_bytes, content_type)
        if len(pcm) < _MIN_SAMPLES or not pcm.any():
            return ""
        await self.ensure_loaded()
        return await asyncio.to_thread(self._transcribe, pcm)
