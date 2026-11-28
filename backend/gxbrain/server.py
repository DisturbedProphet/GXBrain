"""The GXBrain HTTP API and installed PWA."""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import mimetypes
import os
import time
from contextlib import aclosing

from aiohttp import hdrs, web
from aiohttp.multipart import BodyPartReader

from .agent import Agent
from .auth import Auth
from .claude_client import ClaudeHaikuClient
from .config import Config, SettingsStore, parse_speed

log = logging.getLogger(__name__)
MAX_AUDIO_BYTES = 24 * 1024 * 1024
MANIFEST_TYPE = "application/manifest+json"
PREWARM_TASK_KEY = web.AppKey("prewarm_task", asyncio.Task)


async def _body(request: web.Request) -> dict:
    try:
        data = await request.json()
    except (TypeError, ValueError):
        raise ValueError("Expected a JSON object") from None
    if not isinstance(data, dict):
        raise ValueError("Expected a JSON object")
    return data


def _text(data: dict, name: str, max_length: int = 16_000) -> str:
    value = data.get(name)
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{name} must be a nonempty string")
    value = value.strip()
    if len(value) > max_length:
        raise ValueError(f"{name} must be at most {max_length} characters")
    return value


def _flag(data: dict, name: str, default: bool | None) -> bool | None:
    if name not in data:
        return default
    value = data[name]
    if type(value) is not bool:
        raise ValueError(f"{name} must be a boolean")
    return value


async def _audio(request: web.Request) -> tuple[bytes, str]:
    if not request.content_type.startswith("multipart/"):
        return await request.read(), request.headers.get(hdrs.CONTENT_TYPE, "audio/webm")

    if request.content_length is not None and request.content_length > MAX_AUDIO_BYTES:
        raise web.HTTPRequestEntityTooLarge(max_size=MAX_AUDIO_BYTES, actual_size=request.content_length)
    audio = bytearray()
    size = 0
    content_type = "audio/webm"
    found = False
    try:
        reader = await request.multipart()
        async for part in reader:
            if not isinstance(part, BodyPartReader):
                raise ValueError("Expected a multipart audio field")
            keep = part.name == "audio" and not found
            if keep:
                found = True
                content_type = part.headers.get(hdrs.CONTENT_TYPE, content_type)
            while chunk := await part.read_chunk():
                size += len(chunk)
                if size > MAX_AUDIO_BYTES:
                    raise web.HTTPRequestEntityTooLarge(max_size=MAX_AUDIO_BYTES, actual_size=size)
                if keep:
                    audio.extend(chunk)
    except (AssertionError, LookupError) as exc:
        raise ValueError("Invalid multipart audio") from exc
    return bytes(audio), content_type


@web.middleware
async def _api_errors(request: web.Request, handler):
    if not request.path.startswith("/api/"):
        return await handler(request)
    try:
        return await handler(request)
    except ValueError as exc:
        return web.json_response({"error": str(exc)}, status=400)
    except web.HTTPException as exc:
        headers = {name: value for name, value in exc.headers.items()
                   if name.lower() not in {"content-type", "content-length"}}
        return web.json_response({"error": exc.reason}, status=exc.status, headers=headers)
    except Exception:
        log.exception("API request failed on %s", request.path)
        return web.json_response({"error": "The request could not be completed"}, status=500)


def create_app(config: Config | None = None, *, auth=None, settings=None, claude=None,
               tts=None, stt=None, registry=None, facts=None, history=None,
               lights=None, fol=None, search=None, agent=None) -> web.Application:
    """Build the app, with injectable integrations for local tests."""
    config = config or Config.from_env()
    auth = Auth(config.data_dir) if auth is None else auth
    settings = SettingsStore(config.data_dir) if settings is None else settings
    if claude is None:
        claude = ClaudeHaikuClient(config.claude_url, config.claude_token_file, claude_bin=config.claude_bin)
    if tts is None:
        from .voice.kokoro_tts import KokoroTTS

        tts = KokoroTTS(config.kokoro_dir, default_voice=settings.get()["kokoro_voice"])
    if stt is None:
        from .voice.stt import WhisperSTT

        stt = WhisperSTT(config.stt_model)
    if lights is None:
        from .tools.lights import LightsController

        lights = LightsController(config.light_address, config.data_dir / "scenes.json")
    if fol is None:
        from .tools.fol import FolClient

        fol = FolClient(config.fol_data_dir, config.fol_url)
    if search is None:
        from .tools.search import SearchClient

        search = SearchClient(config.searxng_url)
    if facts is None or history is None:
        from .tools.memory import ConversationLog, FactsStore

        if facts is None:
            facts = FactsStore(config.data_dir / "knowledge.md", seed_from=config.roombrain_facts)
        if history is None:
            history = ConversationLog(config.data_dir / "memory.db")
    if registry is None:
        from .tools import build_tool_registry

        registry = build_tool_registry(lights, fol, search, history, facts)
    if agent is None:
        agent = Agent(claude, registry, facts, history, tts, settings)

    static_root = config.static_dir.resolve()
    try:
        build_identity = (static_root / "index.html").read_bytes()
    except OSError:
        build_identity = str(time.time_ns()).encode("ascii")
    version = hashlib.sha256(build_identity).hexdigest()[:12]

    async def health(_):
        return web.json_response({"ok": True, "version": version, "service": "gxbrain"},
                                 headers={"Cache-Control": "no-cache"})

    async def version_json(_):
        return web.json_response({"version": version}, headers={"Cache-Control": "no-cache"})

    async def status(_):
        claude_status, search_status = await asyncio.gather(claude.status(), search.is_searxng_reachable())
        fol_summary = fol.summary()
        preferences = settings.get()
        return web.json_response({
            "version": version,
            "claude": claude_status,
            "kokoro": {"ready": tts.is_ready(), "voice": preferences["kokoro_voice"],
                       "speed": preferences["kokoro_speed"], "voices_count": len(tts.list_voices())},
            "stt": {"ready": stt.is_ready(), "model": config.stt_model},
            "fol": {"available": fol_summary["available"], "courses_count": len(fol_summary["courses"]),
                    "upcoming_count": len(fol_summary["upcoming"]), "last_sync_at": fol_summary["last_sync_at"]},
            "searxng": {"reachable": search_status},
            "lights": {"address": lights.address, "state": lights.snapshot()["state"]},
            "knowledge": {"facts_count": len(facts.facts()), "turns_count": history.count()},
        })

    async def transcribe(request):
        data, content_type = await _audio(request)
        if not data:
            raise ValueError("Audio is required")
        started = time.perf_counter()
        text = await stt.transcribe(data, content_type)
        return web.json_response({"text": text, "stt_ms": round((time.perf_counter() - started) * 1000)})

    async def chat(request):
        payload = await _body(request)
        message = _text(payload, "message")
        session_id = _text(payload, "session_id", 128) if payload.get("session_id") is not None else None
        voice_mode = _flag(payload, "voice_mode", False)
        speak = _flag(payload, "speak", None)
        response = web.StreamResponse(headers={
            hdrs.CONTENT_TYPE: "text/event-stream; charset=utf-8",
            hdrs.CACHE_CONTROL: "no-cache, no-transform",
            "X-Accel-Buffering": "no",
        })
        await response.prepare(request)
        try:
            async with aclosing(agent.stream(message, session_id, voice_mode=voice_mode, speak=speak)) as stream:
                async for event in stream:
                    data = json.dumps(event["data"], ensure_ascii=True)
                    await response.write(f"event: {event['event']}\ndata: {data}\n\n".encode("utf-8"))
            await response.write_eof()
        except (ConnectionError, OSError):
            log.debug("Chat client disconnected")
        return response

    async def synthesize(request):
        payload = await _body(request)
        preferences = settings.get()
        text = _text(payload, "text")
        voice = _text(payload, "voice", 500) if payload.get("voice") is not None else preferences["kokoro_voice"]
        speed = parse_speed(payload.get("speed", preferences["kokoro_speed"]))
        wav = await tts.synthesize(text, voice, speed)
        return web.Response(body=wav, content_type="audio/wav")

    async def voices(_):
        preferences = settings.get()
        return web.json_response({"current": preferences["kokoro_voice"], "speed": preferences["kokoro_speed"],
                                  "voices": tts.list_voices()})

    async def get_settings(_):
        return web.json_response(settings.get())

    async def update_settings(request):
        return web.json_response(settings.update(await _body(request)))

    async def get_lights(_):
        return web.json_response(lights.snapshot())

    async def set_lights(request):
        payload = await _body(request)
        payload["action"] = _text(payload, "action")
        ok, message = await registry.execute("lights", payload)
        return web.json_response({"ok": ok, "message": message, "state": lights.snapshot()["state"]},
                                 status=200 if ok else 400)

    async def fol_summary(_):
        return web.json_response(fol.summary())

    async def fol_course(request):
        course = fol.course_detail(request.match_info["course_id"])
        if course is None:
            raise web.HTTPNotFound(reason="Course not found")
        return web.json_response(course)

    async def fol_topic(request):
        payload = await _body(request)
        course_id, topic_id = (_text(payload, key, 128) for key in ("course_id", "topic_id"))
        try:
            result = await fol.fetch_topic_content(course_id, topic_id)
        except Exception as exc:
            from .tools.registry import ToolError

            if isinstance(exc, ToolError):
                raise web.HTTPBadGateway(reason=str(exc)) from exc
            raise
        return web.json_response(result)

    async def get_knowledge(_):
        return web.json_response({"facts": facts.facts()})

    async def update_knowledge(request):
        fact = _text(await _body(request), "fact")
        if request.method == "DELETE":
            facts.remove_exact(fact)
        else:
            facts.add(fact)
        return web.json_response({"ok": True, "facts": facts.facts()})

    async def list_history(request):
        limit = int(request.query.get("limit", 40))
        if not 1 <= limit <= 500:
            raise ValueError("limit must be between 1 and 500")
        query = request.query.get("q", "").strip()
        turns = history.search(query, limit) if query else history.recent(limit)
        return web.json_response({"turns": turns})

    async def delete_turn(request):
        turn_id = int(request.match_info["id"])
        history.delete(turn_id)
        return web.json_response({"ok": True})

    async def delete_history(_):
        return web.json_response({"ok": True, "deleted": history.delete_all()})

    async def static(request):
        path = request.match_info["path"] or "index.html"
        if path.startswith(("api/", "/")) or any(part in {"", ".", ".."} for part in path.split("/")):
            raise web.HTTPNotFound()
        try:
            file = (static_root / path).resolve()
        except (OSError, RuntimeError, ValueError):
            raise web.HTTPNotFound() from None
        if file != static_root / path or not file.is_file():
            if path == "index.html":
                raise web.HTTPServiceUnavailable(reason="Build the GXBrain frontend to open the app")
            raise web.HTTPNotFound()
        cache = "public, max-age=31536000, immutable" if path.startswith("assets/") else "no-cache"
        content_type = MANIFEST_TYPE if path == "manifest.webmanifest" else mimetypes.guess_type(path)[0]
        return web.FileResponse(file, headers={hdrs.CACHE_CONTROL: cache,
                                               hdrs.CONTENT_TYPE: content_type or "application/octet-stream"})

    app = web.Application(middlewares=[auth.middleware, _api_errors], client_max_size=MAX_AUDIO_BYTES)

    async def _prewarm_voice(application: web.Application) -> None:
        if os.environ.get("GXBRAIN_PREWARM", "1") == "0":
            return
        async def _warm() -> None:
            try:
                if callable(getattr(tts, "model_files_present", None)) and tts.model_files_present():
                    await tts.ensure_loaded()
                    log.info("Pre-warmed Kokoro TTS")
            except Exception as exc:
                log.warning("Kokoro TTS pre-warm failed: %s", exc)
            try:
                if callable(getattr(stt, "ensure_loaded", None)) and callable(getattr(tts, "model_files_present", None)) and tts.model_files_present():
                    await stt.ensure_loaded()
                    log.info("Pre-warmed Whisper STT")
            except Exception as exc:
                log.warning("Whisper STT pre-warm failed: %s", exc)
        application[PREWARM_TASK_KEY] = asyncio.create_task(_warm())

    async def _cancel_prewarm(application: web.Application) -> None:
        task = application.get(PREWARM_TASK_KEY)
        if task and not task.done():
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass

    app.on_startup.append(_prewarm_voice)
    app.on_cleanup.append(_cancel_prewarm)
    app.add_routes([
        web.get("/api/health", health),
        web.get("/version.json", version_json),
        web.get("/auth", auth.pair),
        web.post("/api/auth/logout", auth.logout),
        web.get("/api/status", status),
        web.post("/api/transcribe", transcribe),
        web.post("/api/chat", chat),
        web.post("/api/tts", synthesize),
        web.get("/api/voices", voices),
        web.get("/api/settings", get_settings),
        web.patch("/api/settings", update_settings),
        web.get("/api/lights", get_lights),
        web.post("/api/lights", set_lights),
        web.get("/api/fol/summary", fol_summary),
        web.get("/api/fol/course/{course_id}", fol_course),
        web.post("/api/fol/topic-content", fol_topic),
        web.get("/api/knowledge", get_knowledge),
        web.post("/api/knowledge", update_knowledge),
        web.delete("/api/knowledge", update_knowledge),
        web.get("/api/history", list_history),
        web.delete("/api/history/{id}", delete_turn),
        web.delete("/api/history", delete_history),
        web.get("/{path:.*}", static),
    ])
    return app
