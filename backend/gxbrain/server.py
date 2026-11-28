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
from functools import cache

from aiohttp import hdrs, web
from aiohttp.multipart import BodyPartReader

from .agent import Agent
from .auth import Auth
from .claude_client import ClaudeHaikuClient
from .config import DEFAULT_SETTINGS, Config, SettingsStore, parse_setting, parse_speed
from .secrets_vault import SealedSecretsStore
from .tools.lights import ClientLights, parse_light_scenes, parse_light_state
from .tools.registry import ToolError
from .vault import OpaqueVaultStore, VaultAlreadyInitialized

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


def _object(data: dict, name: str) -> dict:
    value = data.get(name, {})
    if not isinstance(value, dict):
        raise ValueError(f"{name} must be an object")
    return value


def _private_chat_options(payload: dict, e2ee_mode: bool) -> dict:
    try:
        state = parse_light_state(_object(payload, "light_state"))
        scenes = parse_light_scenes(_object(payload, "light_scenes"))
    except ToolError as exc:
        raise ValueError(str(exc)) from None
    options = {"light_state": state, "light_scenes": scenes}
    if not e2ee_mode:
        return options
    facts = payload.get("ephemeral_facts", [])
    if not isinstance(facts, list) or not all(isinstance(fact, str) for fact in facts):
        raise ValueError("ephemeral_facts must be an array of strings")
    if len(facts) > 100 or sum(len(fact.encode("utf-8")) for fact in facts) > 32 * 1024:
        raise ValueError("ephemeral_facts exceeds size limit")
    turns = payload.get("recent_turns", [])
    fields = ("user_text", "assistant_text")
    if not isinstance(turns, list) or not all(
        isinstance(turn, dict) and all(isinstance(turn.get(key), str) for key in fields) for turn in turns
    ):
        raise ValueError("recent_turns must be an array of user and assistant turns")
    if len(turns) > 12 or sum(
        len(turn["user_text"].encode("utf-8")) + len(turn["assistant_text"].encode("utf-8")) for turn in turns
    ) > 32 * 1024:
        raise ValueError("recent_turns exceeds size limit")
    preferences = _object(payload, "client_preferences")
    return {
        **options, "e2ee_mode": True, "ephemeral_facts": facts,
        "recent_turns": [{key: turn[key] for key in fields} for turn in turns],
        "client_preferences": {key: parse_setting(key, preferences[key])
                               for key in DEFAULT_SETTINGS if key in preferences},
    }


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
    if settings is None:
        settings = SettingsStore(config.data_dir, load_persisted=not config.e2ee_required)
    vault = OpaqueVaultStore(config.data_dir / "vault.db")
    secrets = SealedSecretsStore(config.data_dir / "secrets.enc")
    if claude is None:
        claude = ClaudeHaikuClient(config.claude_url, config.claude_token_file, claude_bin=config.claude_bin,
                                   token_provider=lambda: secrets.get("claude_oauth_token"))
    if tts is None:
        from .voice.kokoro_tts import KokoroTTS

        tts = KokoroTTS(config.kokoro_dir, default_voice=settings.get()["kokoro_voice"])
    if stt is None:
        from .voice.stt import WhisperSTT

        stt = WhisperSTT(config.stt_model)
    if lights is None and config.lights_mode == "client":
        lights = ClientLights(config.light_address)
    elif lights is None:
        from .tools.lights import LightsController

        scenes_file = None if config.e2ee_required else config.data_dir / "scenes.json"
        lights = LightsController(config.light_address, scenes_file)
    if fol is None:
        from .tools.fol import FolClient

        fol = FolClient(config.fol_data_dir, config.fol_url, fol_token=config.fol_token,
                        token_file=config.fol_token_file, token_provider=lambda: secrets.get("fol_token"),
                        url_provider=lambda: secrets.get("fol_url"))
    if search is None:
        from .tools.search import SearchClient

        search = SearchClient(config.searxng_url)

    def require_legacy_storage():
        if config.e2ee_required:
            raise web.HTTPForbidden(reason="Server is in E2EE mode; use /api/vault.")

    @cache
    def legacy_facts():
        require_legacy_storage()
        from .tools.memory import FactsStore

        return facts if facts is not None else FactsStore(
            config.data_dir / "knowledge.md", seed_from=config.roombrain_facts,
        )

    @cache
    def legacy_history():
        require_legacy_storage()
        from .tools.memory import ConversationLog

        return history if history is not None else ConversationLog(config.data_dir / "memory.db")

    @cache
    def get_registry(e2ee_mode):
        if registry is not None:
            return registry
        from .tools import build_tool_registry

        return build_tool_registry(lights, fol, search, None if e2ee_mode else legacy_history(),
                                   None if e2ee_mode else legacy_facts())

    @cache
    def get_agent(e2ee_mode):
        if agent is not None:
            return agent
        return Agent(claude, get_registry(e2ee_mode), None if e2ee_mode else legacy_facts(),
                     None if e2ee_mode else legacy_history(), tts, settings,
                     lights_mode=config.lights_mode, lights=lights)

    async def fresh_fol_summary():
        if ensure_fresh := getattr(fol, "ensure_fresh", None):
            await ensure_fresh()
        return fol.summary()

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
        claude_status, search_status, fol_summary, secret_status = await asyncio.gather(
            claude.status(), search.is_searxng_reachable(), fresh_fol_summary(), asyncio.to_thread(secrets.status),
        )
        preferences = settings.get()
        knowledge = ({"facts_count": vault.count_items("facts"), "turns_count": vault.count_items("history")}
                     if config.e2ee_required else
                     {"facts_count": len(legacy_facts().facts()), "turns_count": legacy_history().count()})
        return web.json_response({
            "version": version,
            "claude": claude_status,
            "kokoro": {"ready": tts.is_ready(), "voice": preferences["kokoro_voice"],
                       "speed": preferences["kokoro_speed"], "voices_count": len(tts.list_voices())},
            "stt": {"ready": stt.is_ready(), "model": config.stt_model},
            "fol": {"available": fol_summary["available"], "courses_count": len(fol_summary["courses"]),
                    "upcoming_count": len(fol_summary["upcoming"]), "last_sync_at": fol_summary["last_sync_at"]},
            "searxng": {"reachable": search_status},
            "lights": {"mode": config.lights_mode, "address": lights.address, "state": lights.snapshot()["state"]},
            "knowledge": knowledge,
            "e2ee": {"required": config.e2ee_required, "vault_initialized": vault.is_initialized(),
                     "secrets_sealed": secret_status["sealed"], "secrets_unlocked": secret_status["unlocked"]},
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
        e2ee_mode = _flag(payload, "e2ee_mode", False) or config.e2ee_required
        options = _private_chat_options(payload, e2ee_mode) if e2ee_mode or config.lights_mode == "client" else {}
        active_agent = get_agent(e2ee_mode)
        response = web.StreamResponse(headers={
            hdrs.CONTENT_TYPE: "text/event-stream; charset=utf-8",
            hdrs.CACHE_CONTROL: "no-store, no-transform" if e2ee_mode else "no-cache, no-transform",
            "X-Accel-Buffering": "no",
        })
        await response.prepare(request)
        try:
            async with aclosing(active_agent.stream(message, session_id, voice_mode=voice_mode, speak=speak,
                                                     **options)) as stream:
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
        require_legacy_storage()
        return web.json_response(settings.update(await _body(request)))

    async def get_lights(_):
        return web.json_response(lights.snapshot())

    async def set_lights(request):
        if config.lights_mode == "client":
            raise web.HTTPConflict(reason="Client lights must be controlled from a paired device.")
        payload = await _body(request)
        payload["action"] = _text(payload, "action")
        ok, message = await get_registry(config.e2ee_required).execute("lights", payload)
        return web.json_response({"ok": ok, "message": message, "state": lights.snapshot()["state"]},
                                 status=200 if ok else 400)

    async def fol_summary(_):
        return web.json_response(await fresh_fol_summary())

    async def fol_course(request):
        if ensure_fresh := getattr(fol, "ensure_fresh", None):
            await ensure_fresh()
        course = fol.course_detail(request.match_info["course_id"])
        if course is None:
            raise web.HTTPNotFound(reason="Course not found")
        return web.json_response(course)

    async def fol_topic(request):
        payload = await _body(request)
        course_id, topic_id = (_text(payload, key, 128) for key in ("course_id", "topic_id"))
        try:
            result = await fol.fetch_topic_content(course_id, topic_id)
        except ToolError as exc:
            raise web.HTTPBadGateway(reason=str(exc)) from exc
        return web.json_response(result)

    async def get_knowledge(_):
        return web.json_response({"facts": legacy_facts().facts()})

    async def update_knowledge(request):
        facts = legacy_facts()
        fact = _text(await _body(request), "fact")
        if request.method == "DELETE":
            facts.remove_exact(fact)
        else:
            facts.add(fact)
        return web.json_response({"ok": True, "facts": facts.facts()})

    async def list_history(request):
        history = legacy_history()
        limit = int(request.query.get("limit", 40))
        if not 1 <= limit <= 500:
            raise ValueError("limit must be between 1 and 500")
        query = request.query.get("q", "").strip()
        turns = history.search(query, limit) if query else history.recent(limit)
        return web.json_response({"turns": turns})

    async def delete_turn(request):
        history = legacy_history()
        turn_id = int(request.match_info["id"])
        history.delete(turn_id)
        return web.json_response({"ok": True})

    async def delete_history(_):
        return web.json_response({"ok": True, "deleted": legacy_history().delete_all()})

    async def get_vault_meta(_):
        return web.json_response(vault.get_meta())

    async def put_vault_meta(request):
        data = await _body(request)
        try:
            meta = vault.set_meta(data.get("salt"), data.get("iterations"),
                                  data.get("canary_iv"), data.get("canary_ct"), _flag(data, "reset", False))
        except VaultAlreadyInitialized as exc:
            raise web.HTTPConflict(reason=str(exc)) from None
        return web.json_response(meta)

    async def list_vault_items(request):
        namespace = request.match_info["namespace"]
        return web.json_response({"namespace": namespace, "items": vault.list_items(namespace)})

    async def put_vault_item(request):
        data = await _body(request)
        return web.json_response(vault.put_item(request.match_info["namespace"], request.match_info["item_id"],
                                                data.get("iv"), data.get("ciphertext")))

    async def delete_vault_item(request):
        vault.delete_item(request.match_info["namespace"], request.match_info["item_id"])
        return web.json_response({"ok": True})

    async def clear_vault_namespace(request):
        return web.json_response({"ok": True, "deleted": vault.clear_namespace(request.match_info["namespace"])})

    async def secrets_status(_):
        return web.json_response(await asyncio.to_thread(secrets.status))

    async def unlock_secrets(request):
        data = await _body(request)
        await asyncio.to_thread(secrets.unlock, data.get("passphrase"))
        return web.json_response({"ok": True, "unlocked": True})

    async def seal_secrets(request):
        data = await _body(request)
        await asyncio.to_thread(
            secrets.seal, data.get("passphrase"), data.get("secrets"),
            current_passphrase=data.get("current_passphrase"),
        )
        return web.json_response({"ok": True, "unlocked": True})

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
        web.get("/api/vault/meta", get_vault_meta),
        web.put("/api/vault/meta", put_vault_meta),
        web.get("/api/vault/{namespace}", list_vault_items),
        web.delete("/api/vault/{namespace}", clear_vault_namespace),
        web.put("/api/vault/{namespace}/{item_id}", put_vault_item),
        web.delete("/api/vault/{namespace}/{item_id}", delete_vault_item),
        web.get("/api/secrets/status", secrets_status),
        web.post("/api/secrets/unlock", unlock_secrets),
        web.post("/api/secrets/seal", seal_secrets),
        web.get("/{path:.*}", static),
    ])
    return app
