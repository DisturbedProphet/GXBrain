import asyncio
import io
import shutil
import subprocess
import sys
import unittest
import wave
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import Mock, patch

import numpy as np

from gxbrain.voice.audio import decode_audio_to_pcm16k, float32_to_wav
from gxbrain.voice.kokoro_tts import KokoroTTS, clean_speech_text, parse_voice_mix
from gxbrain.voice.stt import WhisperSTT


class AudioTests(unittest.IsolatedAsyncioTestCase):
    def test_wav_output_clips_samples_and_uses_mono_pcm(self):
        audio = float32_to_wav(np.array([-2, -0.5, 0, 0.5, 2], dtype=np.float32))
        with wave.open(io.BytesIO(audio)) as wav:
            self.assertEqual((wav.getframerate(), wav.getnchannels(), wav.getsampwidth()), (24000, 1, 2))
            self.assertEqual(np.frombuffer(wav.readframes(5), "<i2").tolist(),
                             [-32767, -16383, 0, 16383, 32767])

    async def test_decode_16khz_wav_without_ffmpeg(self):
        audio = float32_to_wav(np.array([0, 0.5, -0.5], dtype=np.float32), 16000)
        with patch("asyncio.create_subprocess_exec") as subprocess_exec:
            samples = await decode_audio_to_pcm16k(audio, "audio/wav")
        subprocess_exec.assert_not_called()
        self.assertEqual(samples.dtype, np.float32)
        np.testing.assert_array_equal(samples, [0, 16383 / 32768, -16383 / 32768])

    async def test_empty_and_truncated_wav(self):
        audio = float32_to_wav(np.ones(10, dtype=np.float32), 16000)
        for invalid in (b"", audio[:-1], float32_to_wav(np.zeros(0), 16000)):
            with self.subTest(length=len(invalid)), self.assertRaises(ValueError):
                await decode_audio_to_pcm16k(invalid, "audio/wav")

    @unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg is required for codec integration")
    async def test_real_browser_formats_and_resampled_wav(self):
        source = float32_to_wav(np.full(4800, 0.2, dtype=np.float32))
        formats = (
            ("audio/mp4", "mp4", "aac", "mp4"),
            ("audio/m4a", "ipod", "aac", "m4a"),
            ("audio/aac", "adts", "aac", "aac"),
            ("audio/webm", "webm", "libopus", "webm"),
            ("audio/ogg", "ogg", "libopus", "ogg"),
            ("audio/wav", "wav", "pcm_s16le", "wav"),
        )
        with TemporaryDirectory() as directory:
            for content_type, container, codec, extension in formats:
                with self.subTest(content_type=content_type):
                    path = Path(directory) / f"voice.{extension}"
                    await asyncio.to_thread(
                        subprocess.run,
                        ["ffmpeg", "-v", "error", "-i", "pipe:0", "-c:a", codec, "-f", container, str(path)],
                        input=source, check=True, capture_output=True,
                    )
                    samples = await decode_audio_to_pcm16k(path.read_bytes(), content_type)
                    self.assertEqual((samples.ndim, samples.dtype), (1, np.float32))
                    self.assertGreaterEqual(len(samples), 3100)
                    # Raw ADTS AAC keeps encoder priming and trailing frame padding.
                    self.assertLess(len(samples), 4600 if codec == "aac" and container == "adts" else 3800)
                    self.assertGreater(np.max(np.abs(samples)), 0.1)

    @unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg is required for codec integration")
    async def test_mp4_with_metadata_after_audio(self):
        source = float32_to_wav(np.random.default_rng(1).normal(0, 0.2, 24000 * 12))
        with TemporaryDirectory() as directory:
            path = Path(directory) / "voice.m4a"
            await asyncio.to_thread(
                subprocess.run,
                ["ffmpeg", "-v", "error", "-i", "pipe:0", "-c:a", "aac", "-b:a", "128k", str(path)],
                input=source, check=True, capture_output=True,
            )
            audio = path.read_bytes()
        self.assertLess(audio.index(b"mdat"), audio.index(b"moov"))
        samples = await decode_audio_to_pcm16k(audio, 'audio/mp4; codecs="mp4a.40.2"')
        self.assertAlmostEqual(len(samples) / 16000, 12, delta=0.1)


class SpeechTextTests(unittest.TestCase):
    def test_parse_voice_mix_matches_roombrain(self):
        known = {"bm_george", "bm_lewis", "af_heart"}
        mix = parse_voice_mix("bm_lewis:40, bm_george:59, bm_george, af_heart:nan, bad:100", known)
        self.assertEqual(mix, [("bm_george", 60.0), ("bm_lewis", 40.0)])
        self.assertEqual(parse_voice_mix("bm_george:0,bm_lewis:inf", known), [])

    def test_clean_speech_text_retains_link_labels_and_code_text(self):
        text = "### **Hello**,\n_this_ is [GXBrain](https://example.com) with `voice_mode`."
        self.assertEqual(clean_speech_text(text), "Hello, this is GXBrain with voice_mode.")

    def test_clean_speech_text_handles_nested_emphasis(self):
        text = "**Bold with *italic*.** _Italic with __bold___ and voice_mode."
        self.assertEqual(clean_speech_text(text), "Bold with italic. Italic with bold and voice_mode.")


class KokoroTests(unittest.IsolatedAsyncioTestCase):
    async def test_lazy_load_list_voices_and_synthesize(self):
        engine = Mock()
        engine.get_voices.return_value = ["am_sample_voice", "af_heart", "bm_lewis", "bm_george", "jf_alpha"]
        engine.get_voice_style.side_effect = {
            "bm_george": np.array([1, 3], dtype=np.float32),
            "bm_lewis": np.array([4, 6], dtype=np.float32),
            "af_heart": np.array([7, 9], dtype=np.float32),
        }.__getitem__
        engine.create.return_value = (np.array([0.25, -0.25], dtype=np.float32), 24000)
        constructor = Mock(return_value=engine)
        with TemporaryDirectory() as directory, patch.dict(sys.modules, {
            "kokoro_onnx": SimpleNamespace(Kokoro=constructor),
        }):
            model_dir = Path(directory)
            tts = KokoroTTS(model_dir)
            self.assertFalse(tts.is_ready())
            self.assertFalse(tts.model_files_present())
            self.assertEqual(tts.list_voices()[0]["id"], "am_michael:55,bm_george:30,bm_lewis:15")
            self.assertEqual(tts.list_voices()[1]["id"], "af_heart:50,bf_emma:35,af_nova:15")
            constructor.assert_not_called()
            (model_dir / "kokoro-v1.0.onnx").touch()
            (model_dir / "voices-v1.0.bin").touch()
            self.assertTrue(tts.model_files_present())
            await asyncio.gather(tts.ensure_loaded(), tts.ensure_loaded())
            self.assertTrue(tts.is_ready())
            constructor.assert_called_once_with(str(model_dir / "kokoro-v1.0.onnx"),
                                                str(model_dir / "voices-v1.0.bin"))
            self.assertEqual(tts.list_voices(), [
                {"id": "bm_george", "name": "George", "accent": "British", "gender": "male"},
                {"id": "af_heart", "name": "Heart", "accent": "American", "gender": "female"},
                {"id": "bm_lewis", "name": "Lewis", "accent": "British", "gender": "male"},
                {"id": "am_sample_voice", "name": "Sample Voice", "accent": "American", "gender": "male"},
            ])
            audio = await tts.synthesize("**Hello!**", "bm_george:60,bm_lewis:40", speed=2.0)
            args, kwargs = engine.create.call_args
            self.assertEqual(args, ("Hello!",))
            self.assertEqual((kwargs["lang"], kwargs["speed"]), ("en-gb", 1.6))
            np.testing.assert_allclose(kwargs["voice"], [2.2, 4.2])
            with wave.open(io.BytesIO(audio)) as wav:
                self.assertEqual((wav.getframerate(), wav.getnchannels(), wav.getnframes()), (24000, 1, 2))

            await tts.synthesize("a" * 1600, "bm_lewis:40,af_heart:60", speed=0.1)
            args, kwargs = engine.create.call_args
            self.assertEqual(len(args[0]), 1500)
            self.assertEqual((kwargs["lang"], kwargs["speed"]), ("en-us", 0.6))
            np.testing.assert_allclose(kwargs["voice"], [5.8, 7.8])
            await tts.synthesize("Hello", "unknown")
            args, kwargs = engine.create.call_args
            self.assertEqual((args, kwargs["speed"], kwargs["lang"]), (("Hello",), 1.0, "en-gb"))
            np.testing.assert_allclose(kwargs["voice"], [2.0, 4.0])


class WhisperTests(unittest.IsolatedAsyncioTestCase):
    async def test_load_and_transcribe_real_wav_with_mocked_model(self):
        engine = Mock()
        engine.transcribe.return_value = (
            iter([SimpleNamespace(text=" Hello "), SimpleNamespace(text=""), SimpleNamespace(text=" world.")]),
            None,
        )
        constructor = Mock(return_value=engine)
        with patch.dict(sys.modules, {"faster_whisper": SimpleNamespace(WhisperModel=constructor)}):
            stt = WhisperSTT()
            self.assertFalse(stt.is_ready())
            silent = float32_to_wav(np.zeros(16000, dtype=np.float32), 16000)
            short = float32_to_wav(np.ones(100, dtype=np.float32), 16000)
            self.assertEqual(await stt.transcribe(silent, "audio/wav"), "")
            self.assertEqual(await stt.transcribe(short, "audio/wav"), "")
            constructor.assert_not_called()

            audio = float32_to_wav(np.full(4000, 0.5, dtype=np.float32), 16000)
            self.assertEqual(await stt.transcribe(audio, "audio/wav"), "Hello world.")
            self.assertTrue(stt.is_ready())
            constructor.assert_called_once_with("base.en", device="cpu", compute_type="int8", cpu_threads=4)
            args, kwargs = engine.transcribe.call_args
            np.testing.assert_array_equal(args[0], np.full(4000, 16383 / 32768, dtype=np.float32))
            self.assertEqual(kwargs, {
                "language": "en",
                "beam_size": 1,
                "vad_filter": True,
                "vad_parameters": {"min_silence_duration_ms": 300},
            })
