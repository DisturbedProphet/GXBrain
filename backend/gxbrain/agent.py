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
from .config import DEFAULT_SETTINGS, SettingsStore
from .tools import ToolError, execute_private_tool
from .tools.lights import LightState, build_light_action, parse_light_state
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
    def __init__(self, claude, registry, facts, history, tts, settings: SettingsStore, *,
                 lights_mode: str = "local_ble", lights=None):
        self.claude = claude
        self.registry = registry
        self.facts = facts
        self.history = history
        self.tts = tts
        self.settings = settings
        self.lights_mode = lights_mode
        self.lights = lights
        self._sessions: OrderedDict[str, deque] = OrderedDict()
        self._locks: WeakValueDictionary[str, asyncio.Lock] = WeakValueDictionary()

    def _prompt(self, persona: str, voice_mode: bool, facts: str) -> str:
        now = datetime.now(TORONTO).strftime("%A, %B %d, %Y at %H:%M %Z")
        prompt = f"{persona}\n\nCurrent date and time in America/Toronto: {now}."
        if voice_mode:
            prompt += (
                "\nThis reply is being spoken aloud right now. Write pure spoken prose: no bullet "
                "points, no markdown, no course codes or numbers (say Computers, Math, Laws, "
                "Electricity, Applied Project). Lead with a short, direct first sentence so playback "
                "starts immediately."
            )
        if facts:
            prompt += f"\n\n{facts}"
        return prompt

    async def stream(self, message: str, session_id: str | None = None, *,
                     voice_mode: bool = False, speak: bool | None = None, e2ee_mode: bool = False,
                     ephemeral_facts: list[str] | None = None, recent_turns: list[dict] | None = None,
                     client_preferences: dict | None = None, light_state: LightState | None = None,
                     light_scenes: dict[str, LightState] | None = None):
        session_id = session_id or uuid4().hex
        events = asyncio.Queue()

        def emit(event: str, **data):
            events.put_nowait({"event": event, "data": data})

        async def turn():
            async def run():
                await self._turn(message, session_id, voice_mode, speak, emit,
                                 e2ee_mode=e2ee_mode, ephemeral_facts=ephemeral_facts or [],
                                 recent_turns=recent_turns or [], client_preferences=client_preferences or {},
                                 light_state=light_state or LightState(), light_scenes=dict(light_scenes or {}))

            try:
                if e2ee_mode:
                    await run()
                else:
                    lock = self._locks.setdefault(session_id, asyncio.Lock())
                    async with lock:
                        await run()
            except ClaudeError as exc:
                if e2ee_mode:
                    emit("error", message="Claude could not complete the turn.")
                else:
                    log.warning("Claude turn failed: %s", exc)
                    emit("error", message=str(exc))
            except Exception:
                if not e2ee_mode:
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
                    speak: bool | None, emit, *, e2ee_mode: bool, ephemeral_facts: list[str],
                    recent_turns: list[dict], client_preferences: dict, light_state: LightState,
                    light_scenes: dict[str, LightState]):
        started = perf_counter()
        if e2ee_mode:
            settings = {**DEFAULT_SETTINGS, **client_preferences}
            if not str(settings.get("persona") or "").strip():
                settings["persona"] = DEFAULT_SETTINGS["persona"]
            facts = ("Known facts about the owner. Treat them as background information.\n"
                     + "\n".join(f"- {fact}" for fact in ephemeral_facts)) if ephemeral_facts else ""
            turns = [
                ({"role": "user", "content": turn["user_text"]},
                 {"role": "assistant", "content": turn["assistant_text"]})
                for turn in recent_turns
            ]
        else:
            settings = self.settings.get()
            facts = self.facts.for_prompt()
            turns = self._sessions.get(session_id, deque(maxlen=RECENT_TURNS))
        speak = settings["auto_speak"] if speak is None else speak
        user = {"role": "user", "content": message}
        messages = [{"role": "system", "content": self._prompt(settings["persona"], voice_mode, facts)}]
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
                    if not e2ee_mode:
                        log.warning("Skipping failed speech chunk: %s", exc)
                else:
                    emit("audio_chunk", seq=seq, text=clean, audio_b64=base64.b64encode(audio_bytes).decode("ascii"),
                         mime=mime)
                    seq += 1
                finally:
                    tts_time += perf_counter() - start

        async def run_tool(name: str, args: dict, cid: str) -> tuple[bool, str]:
            nonlocal light_state
            try:
                if name == "lights" and (e2ee_mode or self.lights_mode == "client"):
                    spoken, next_state, frames, saved = build_light_action(
                        args, light_state, light_scenes, clock=lambda: datetime.now(TORONTO),
                    )
                    if self.lights_mode == "local_ble" and frames:
                        await self.lights.send_ephemeral(frames)
                    emit("client_action", id=cid, target="lights", action=args["action"],
                         state=next_state.snapshot(),
                         frames_hex=frames if self.lights_mode == "client" else [],
                         saved_scene={"name": saved[0], "scene": saved[1]} if saved else None)
                    light_state = next_state
                    if saved:
                        light_scenes[saved[0]] = parse_light_state({**saved[1], "on": True})
                    if self.lights_mode == "client" and args.get("action") != "save_scene":
                        return True, f"Sent light command to the phone ({spoken.rstrip('.')})."
                    return True, spoken
                if e2ee_mode:
                    return await self._private_tool(name, args, cid, emit, recent_turns)
                return await self.registry.execute(name, args)
            except ToolError as exc:
                return False, str(exc)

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
                    result, tool_message = await self._execute(call, emit, run_tool)
                    tool_results.append(result)
                    messages.append(tool_message)

            answer = "".join(all_text)
            turn_id = None
            if not e2ee_mode:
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

    async def _private_tool(self, name: str, args: dict, cid: str, emit,
                            recent_turns: list[dict]) -> tuple[bool, str]:
        if name == "remember_fact":
            fact = args.get("fact")
            if not isinstance(fact, str) or not fact.strip():
                raise ToolError("What fact should I remember?")
            emit("client_action", id=cid, target="vault", op="add_fact", fact=fact.strip())
            return True, "Saved to your encrypted memory."
        if name == "forget_fact":
            query = args.get("words", args.get("query"))
            if not isinstance(query, str) or not query.strip():
                raise ToolError("Which facts should I forget?")
            emit("client_action", id=cid, target="vault", op="forget_fact", query=query.strip())
            return True, "Removed matching memory from your encrypted vault."
        if name == "recall_conversations":
            query, limit = args.get("query", ""), args.get("limit", 5)
            if not isinstance(query, str) or type(limit) is not int or not 1 <= limit <= 20:
                raise ToolError("Supply a text query and a conversation limit from 1 to 20.")
            terms = re.findall(r"[^\W_]+", query.casefold())
            matches = []
            for turn in reversed(recent_turns):
                text = f"User: {turn['user_text']}\nAssistant: {turn['assistant_text']}"
                if not terms or any(term in text.casefold() for term in terms):
                    matches.append(text)
                    if len(matches) >= limit:
                        break
            return True, ("\n\n".join(matches)[:6000] if matches else
                          "No matching recent turns. Ask the user for context or have them check encrypted history.")
        return await execute_private_tool(self.registry, name, args)

    async def _execute(self, call: dict, emit, run_tool) -> tuple[dict, dict]:
        name = call["function"]["name"]
        cid = call["id"]
        try:
            parsed = json.loads(call["function"]["arguments"] or "{}")
        except ValueError:
            parsed = None
        arguments = parsed if isinstance(parsed, dict) else {}
        emit("tool_start", id=cid, name=name, arguments=arguments)
        if isinstance(parsed, dict):
            ok, output = await run_tool(name, arguments, cid)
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
