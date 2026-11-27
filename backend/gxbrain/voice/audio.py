"""WAV encoding and browser audio decoding for the voice engines."""

import asyncio
import io
import wave
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np

_STT_RATE = 16000
_MP4_TYPES = {"audio/mp4", "audio/m4a", "audio/x-m4a", "video/mp4"}


def float32_to_wav(samples: np.ndarray, sample_rate: int = 24000) -> bytes:
    """Encode normalized mono samples as 16-bit PCM WAV."""
    pcm = (np.clip(samples, -1, 1) * 32767).astype("<i2")
    with io.BytesIO() as buffer:
        with wave.open(buffer, "wb") as wav:
            wav.setnchannels(1)
            wav.setsampwidth(2)
            wav.setframerate(sample_rate)
            wav.writeframes(pcm.tobytes())
        return buffer.getvalue()


async def wav_to_mp3(wav_bytes: bytes, bitrate: str = "64k") -> tuple[bytes, str]:
    """Compress a valid WAV buffer to compact MP3 for fast mobile streaming; falls back to WAV."""
    if len(wav_bytes) < 4096 or wav_bytes[:4] != b"RIFF" or wav_bytes[8:12] != b"WAVE":
        return wav_bytes, "audio/wav"
    try:
        process = await asyncio.create_subprocess_exec(
            "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error",
            "-f", "wav", "-i", "pipe:0",
            "-codec:a", "libmp3lame", "-b:a", bitrate, "-ac", "1", "-f", "mp3", "pipe:1",
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        output, _ = await process.communicate(wav_bytes)
        if process.returncode == 0 and output:
            return output, "audio/mpeg"
    except (FileNotFoundError, OSError):
        pass
    return wav_bytes, "audio/wav"


def _read_mono_wav(audio_bytes: bytes) -> np.ndarray | None:
    try:
        with wave.open(io.BytesIO(audio_bytes)) as wav:
            if wav.getframerate() != _STT_RATE or wav.getnchannels() != 1:
                return None
            width = wav.getsampwidth()
            frames = wav.getnframes()
            pcm = wav.readframes(frames)
    except (wave.Error, EOFError):
        return None

    if not pcm:
        raise ValueError("Audio contains no samples")
    if len(pcm) != frames * width:
        raise ValueError("Audio contains truncated WAV samples")

    if width == 1:
        samples = np.frombuffer(pcm, dtype=np.uint8).astype(np.float32) - 128
    elif width == 3:
        triplets = np.frombuffer(pcm, dtype=np.uint8).reshape(-1, 3).astype(np.int32)
        samples = triplets[:, 0] | (triplets[:, 1] << 8) | (triplets[:, 2] << 16)
        samples = (samples ^ 0x800000) - 0x800000
    else:
        samples = np.frombuffer(pcm, dtype=f"<i{width}")
    return samples.astype(np.float32, copy=False) / (1 << (width * 8 - 1))


async def _ffmpeg_decode(source: str, data: bytes | None = None) -> tuple[int, bytes, bytes]:
    try:
        process = await asyncio.create_subprocess_exec(
            "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error",
            "-i", source, "-ac", "1", "-ar", str(_STT_RATE), "-f", "f32le", "pipe:1",
            stdin=asyncio.subprocess.PIPE if data is not None else asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
    except FileNotFoundError as exc:
        raise RuntimeError("ffmpeg is required to decode this audio format") from exc

    try:
        output, errors = await process.communicate(data)
    except asyncio.CancelledError:
        if process.returncode is None:
            try:
                process.kill()
            except ProcessLookupError:
                pass
        await process.communicate()
        raise
    assert process.returncode is not None
    return process.returncode, output, errors


async def decode_audio_to_pcm16k(audio_bytes: bytes, content_type: str = "audio/webm") -> np.ndarray:
    """Decode a browser recording to a one-dimensional 16 kHz float32 array."""
    if not audio_bytes:
        raise ValueError("Audio input is empty")

    if audio_bytes[:4] == b"RIFF" and audio_bytes[8:12] == b"WAVE":
        samples = _read_mono_wav(audio_bytes)
        if samples is not None:
            return samples

    status, pcm, errors = await _ffmpeg_decode("pipe:0", audio_bytes)
    media_type = content_type.partition(";")[0].strip().lower()
    if (status or not pcm or errors) and (media_type in _MP4_TYPES or audio_bytes[4:8] == b"ftyp"):
        # MP4 files with metadata at the end can require seeking back to the audio.
        with TemporaryDirectory(prefix="gxbrain-audio-") as directory:
            recording = Path(directory) / "recording.mp4"
            await asyncio.to_thread(recording.write_bytes, audio_bytes)
            status, pcm, errors = await _ffmpeg_decode(str(recording))

    if status or errors:
        detail = errors.decode("utf-8", errors="replace").strip()
        raise ValueError(f"Could not decode audio: {detail or 'invalid audio data'}")
    if not pcm:
        raise ValueError("Audio contains no samples")
    if len(pcm) % 4:
        raise ValueError("Audio contains incomplete samples")
    return np.frombuffer(pcm, dtype="<f4").astype(np.float32, copy=False)
