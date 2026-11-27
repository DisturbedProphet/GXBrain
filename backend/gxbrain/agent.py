"""Session memory, the tool loop, and streamed speech for assistant turns."""
from __future__ import annotations

import asyncio
import base64
import json
import logging
import re
from collections import OrderedDict, deque
from contextlib import aclosing
from datetime import datetime
from time import perf_counter
from uuid import uuid4
from weakref import WeakValueDictionary
from zoneinfo import ZoneInfo

from .claude_client import ClaudeError
from .config import SettingsStore
from .voice.audio import wav_to_mp3

log = logging.getLogger(__name__)
TORONTO = ZoneInfo("America/Toronto")
MAX_TOOL_ROUNDS = 5
RECENT_TURNS = 12
MAX_SESSIONS = 128
BOUNDARY = re.compile(r"""[.!?]["'”’*_~`]*(?=\s)|\n""")


def clean_for_speech(text: str) -> str:
    text = re.sub(r"!?\[([^\]]*)\]\([^\n)]*\)", r"\1", text)

    def keep_punctuation(match: re.Match) -> str:
        return re.search(r"[.!?,;:]*$", match.group()).group()

    text = re.sub(r"\b(?:https?://|www\.)[^\s<>]+", keep_punctuation, text, flags=re.IGNORECASE)
    text = re.sub(r"(?m)^\s*(?:#{1,6}|>|[-+*]|\d+[.)])\s+", "", text)
    text = re.sub(r"[`*_~#]", "", text)
    text = re.sub(r"\s+([,.!?;:])", r"\1", text)
    return " ".join(text.split())


class SentenceSplitter:
    def __init__(self):
        self._buffer = ""

    def feed(self, text: str) -> list[str]:
        self._buffer += text
        chunks = []
        end = 0
        for boundary in BOUNDARY.finditer(self._buffer):
            sentence = self._buffer[end:boundary.end()].strip()
            if len(sentence) >= 28:
                chunks.append(sentence)
                end = boundary.end()
        self._buffer = self._buffer[end:].lstrip()
        return chunks

    def flush(self) -> str:
        remainder, self._buffer = self._buffer.strip(), ""
        return remainder


def _ms(since: float) -> int:
    return round((perf_counter() - since) * 1000)


class Agent:
    def __init__(self, claude, registry, facts, history, tts, settings: SettingsStore):
        self.claude = claude
        self.registry = registry
        self.facts = facts
        self.history = history
        self.tts = tts
        self.settings = settings
        self._sessions: OrderedDict[str, deque] = OrderedDict()
        self._locks: WeakValueDictionary[str, asyncio.Lock] = WeakValueDictionary()

    def _prompt(self, persona: str, voice_mode: bool) -> str:
        now = datetime.now(TORONTO).strftime("%A, %B %d, %Y at %H:%M %Z")
        prompt = f"{persona}\n\nCurrent date and time in America/Toronto: {now}."
        if voice_mode:
            prompt += (
                "\nThis reply is being spoken aloud right now. Write pure spoken prose: no bullet "
                "points, no markdown, no course codes or numbers (say Computers, Math, Laws, "
                "Electricity, Applied Project). Lead with a short, direct first sentence so playback "
                "starts immediately."
            )
        facts = self.facts.for_prompt()
        if facts:
            prompt += f"\n\n{facts}"
        return prompt

    async def stream(self, message: str, session_id: str | None = None, *,
                     voice_mode: bool = False, speak: bool | None = None):
        session_id = session_id or uuid4().hex
        events = asyncio.Queue()

        def emit(event: str, **data):
            events.put_nowait({"event": event, "data": data})

        async def turn():
            try:
                lock = self._locks.setdefault(session_id, asyncio.Lock())
                async with lock:
                    await self._turn(message, session_id, voice_mode, speak, emit)
            except ClaudeError as exc:
                log.warning("Claude turn failed: %s", exc)
                emit("error", message=str(exc))
            except Exception:
                log.exception("Assistant turn failed")
                emit("error", message="The assistant could not complete the turn.")
            finally:
                events.put_nowait(None)

        task = asyncio.create_task(turn())
        try:
            yield {"event": "session", "data": {"session_id": session_id}}
            while (event := await events.get()) is not None:
                yield event
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    async def _turn(self, message: str, session_id: str, voice_mode: bool,
                    speak: bool | None, emit):
        started = perf_counter()
        settings = self.settings.get()
        speak = settings["auto_speak"] if speak is None else speak
        turns = self._sessions.get(session_id, deque(maxlen=RECENT_TURNS))
        user = {"role": "user", "content": message}
        messages = [{"role": "system", "content": self._prompt(settings["persona"], voice_mode)}]
        messages.extend(item for turn in turns for item in turn)
        messages.append(user)
        turn_start = len(messages) - 1
        schemas = self.registry.openai_schemas()
        tool_results = []
        all_text = []
        llm_time = 0.0
        tts_time = 0.0
        sentences = SentenceSplitter()
        speech = asyncio.Queue()

        async def speak_sentences():
            nonlocal tts_time
            seq = 0
            while (sentence := await speech.get()) is not None:
                clean = clean_for_speech(sentence)
                if not clean:
                    continue
                start = perf_counter()
                try:
                    wav = await self.tts.synthesize(clean, settings["kokoro_voice"], settings["kokoro_speed"])
                    audio_bytes, mime = await wav_to_mp3(wav)
                except Exception as exc:
                    log.warning("Skipping failed speech chunk: %s", exc)
                else:
                    emit("audio_chunk", seq=seq, text=clean, audio_b64=base64.b64encode(audio_bytes).decode("ascii"),
                         mime=mime)
                    seq += 1
                finally:
                    tts_time += perf_counter() - start

        speaker = asyncio.create_task(speak_sentences()) if speak else None
        try:
            for round_number in range(MAX_TOOL_ROUNDS + 1):
                tools_enabled = round_number < MAX_TOOL_ROUNDS
                reply_text = []
                calls = {}
                llm_start = perf_counter()
                async with aclosing(self.claude.stream(messages, schemas if tools_enabled else [])) as stream:
                    async for chunk in stream:
                        delta = chunk["choices"][0]["delta"]
                        if text := delta.get("content"):
                            reply_text.append(text)
                            all_text.append(text)
                            emit("delta", text=text)
                            if speaker:
                                for sentence in sentences.feed(text):
                                    speech.put_nowait(sentence)
                        for part in delta.get("tool_calls", []):
                            _append_call(calls, part)
                llm_time += perf_counter() - llm_start
                assistant = {"role": "assistant", "content": "".join(reply_text)}
                messages.append(assistant)
                if not calls:
                    break
                if not tools_enabled:
                    raise ClaudeError("The assistant reached the tool round limit.")
                assistant["tool_calls"] = list(calls.values())
                for call in calls.values():
                    result, tool_message = await self._execute(call, emit)
                    tool_results.append(result)
                    messages.append(tool_message)

            answer = "".join(all_text)
            turn_id = self.history.add(session_id, message, answer, tool_results,
                                       "voice" if voice_mode else "text")
            turns.append(messages[turn_start:])
            self._sessions[session_id] = turns
            self._sessions.move_to_end(session_id)
            if len(self._sessions) > MAX_SESSIONS:
                self._sessions.popitem(last=False)

            if speaker:
                speech.put_nowait(sentences.flush())
                speech.put_nowait(None)
                await speaker
            emit("done", turn_id=turn_id, text=answer, tools=tool_results,
                 timings={"llm_ms": round(llm_time * 1000), "tts_ms": round(tts_time * 1000),
                          "total_ms": _ms(started)})
        finally:
            if speaker and not speaker.done():
                speaker.cancel()
                await asyncio.gather(speaker, return_exceptions=True)

    async def _execute(self, call: dict, emit) -> tuple[dict, dict]:
        name = call["function"]["name"]
        cid = call["id"]
        try:
            parsed = json.loads(call["function"]["arguments"] or "{}")
        except ValueError:
            parsed = None
        arguments = parsed if isinstance(parsed, dict) else {}
        emit("tool_start", id=cid, name=name, arguments=arguments)
        if isinstance(parsed, dict):
            ok, output = await self.registry.execute(name, arguments)
        else:
            ok, output = False, "Tool arguments must be a JSON object."
        result = {"id": cid, "name": name, "ok": ok, "summary": output}
        emit("tool_result", **result)
        message = {"role": "tool", "tool_call_id": cid, "name": name,
                   "content": output if ok else f"Error: {output}"}
        return result, message


def _append_call(calls: dict, part: dict) -> None:
    index = part.get("index", 0)
    call = calls.setdefault(index, {"id": part.get("id") or uuid4().hex, "type": "function",
                                    "function": {"name": "", "arguments": ""}})
    if part.get("id"):
        call["id"] = part["id"]
    function = part.get("function") or {}
    call["function"]["name"] += function.get("name") or ""
    call["function"]["arguments"] += function.get("arguments") or ""
