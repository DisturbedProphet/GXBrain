# GXBrain Architecture & API Contract

GXBrain is a personal iPhone 11 mobile PWA voice AI assistant hosted on the GX10 Linux server (`127.0.0.1:47840`, exposed via isolated userspace Tailscale Funnel on `https://fol-gx10.tailf130cb.ts.net:8443`).

## Directory Structure

```
/Users/gabe/Projects/GXBrain/
├── docs/
│   ├── ARCHITECTURE.md          # This contract
│   └── UI_DESIGN.md             # Mobile UI/UX spec by Claude Opus 5.5
├── backend/
│   ├── pyproject.toml
│   ├── gxbrain/
│   │   ├── __init__.py
│   │   ├── config.py            # Env + TOML/JSON settings & paths
│   │   ├── auth.py              # 256-bit token, timing-safe check, cookie, CSRF, styled Pair HTML
│   │   ├── claude_client.py     # Claude Haiku 5.5 client (Mac bridge 127.0.0.1:8798 + local CLI fallback)
│   │   ├── agent.py             # Multi-turn tool loop + sentence chunker for streaming TTS
│   │   ├── server.py            # aiohttp HTTP/SSE server + static PWA serving + version.json
│   │   ├── main.py              # Entrypoint (`python -m gxbrain.main`)
│   │   ├── voice/
│   │   │   ├── __init__.py
│   │   │   ├── audio.py         # Audio decoding (ffmpeg -> 16kHz PCM) & WAV encoding helpers
│   │   │   ├── kokoro_tts.py    # Kokoro-82M ONNX TTS on GX10 with voice list & blending
│   │   │   └── stt.py           # faster-whisper STT on GX10
│   │   └── tools/
│   │       ├── __init__.py      # Builds default ToolRegistry
│   │       ├── registry.py      # Tool dataclass, Tier, ToolError, ToolRegistry
│   │       ├── keepsmile.py     # KeepSmile KS03 BLE light strip protocol (bleak)
│   │       ├── lights.py        # LightState, scenes, colours, lights tool + UI controller
│   │       ├── fol.py           # Deep FOL snapshot reader + live topic-content proxy + school tools
│   │       ├── search.py        # SearXNG + Wikipedia fallback + SSRF-safe read_page + news
│   │       └── memory.py        # SQLite FTS5 ConversationLog + knowledge.md FactsStore + tools
│   └── tests/
│       ├── test_core.py
│       ├── test_voice.py
│       └── test_tools.py
├── frontend/                    # React + TypeScript + Vite mobile PWA (414×896 iPhone 11 target)
│   ├── package.json
│   ├── vite.config.ts
│   ├── index.html
│   ├── public/
│   │   ├── manifest.webmanifest
│   │   ├── sw.js
│   │   ├── iphone.html          # Mac 414×896 preview harness
│   │   └── icons/               # Edge-to-edge square icons (180, 192, 512, svg)
│   └── src/
└── scripts/
    └── deploy-gx10.sh           # Build + rsync + systemd user unit + smoke test
```

## Runtime Defaults (GX10)

- `GXBRAIN_HOST`: `127.0.0.1`
- `GXBRAIN_PORT`: `47840`
- `GXBRAIN_DATA_DIR`: `~/.local/share/gxbrain`
- `GXBRAIN_STATIC_DIR`: `~/gxbrain/dist` (or `../frontend/dist` in dev)
- `GXBRAIN_CLAUDE_URL`: `http://127.0.0.1:8798`
- `GXBRAIN_CLAUDE_TOKEN_FILE`: `~/room-brain/data/mac_claude.token`
- `GXBRAIN_FOL_DATA_DIR`: `~/.local/share/fol-server`
- `GXBRAIN_FOL_URL`: `http://127.0.0.1:47832`
- `GXBRAIN_SEARXNG_URL`: `http://127.0.0.1:8888`
- `GXBRAIN_LIGHT_ADDRESS`: `23:01:02:7D:64:1E`
- `GXBRAIN_ROOMBRAIN_FACTS`: `~/room-brain/data/facts.md` (seeded on first boot if `knowledge.md` doesn't exist)
- `GXBRAIN_KOKORO_DIR`: `~/.local/share/gxbrain/models/kokoro`
- `GXBRAIN_STT_MODEL`: `base.en`

## HTTP & SSE API Contract

### Auth & Public Routes
- `GET /api/health` (public) -> `{"ok": true, "version": "<hash>", "service": "gxbrain"}`
- `GET /version.json` (public) -> `{"version": "<hash>"}`
- `GET /manifest.webmanifest`, `GET /sw.js`, `GET /favicon.ico`, `GET /icons/*` (public)
- `GET /auth?token=<tok>` -> sets `HttpOnly; SameSite=Lax` (+ `Secure` on HTTPS) cookie `gxbrain_token` and 302 redirects to `/`
- `POST /api/auth/logout` -> clears cookie, returns `{"ok": true}`
- Unauthenticated HTML requests return `401` with styled dark-grey + white-to-light-blue standalone Pair HTML page (with `apple-mobile-web-app-status-bar-style="black"`, `16px` input, accepts raw token or full URL).
- Unauthenticated `/api/*` requests return `401` `{"error": "Authentication required"}`.

### Core Assistant & Voice
- `GET /api/status` ->
  ```json
  {
    "version": "abc123",
    "claude": { "reachable": true, "installed": true, "signed_in": true, "model": "claude-haiku-5-5", "source": "mac_bridge" },
    "kokoro": { "ready": true, "voice": "bm_george", "speed": 1.0, "voices_count": 28 },
    "stt": { "ready": true, "model": "base.en" },
    "fol": { "available": true, "courses_count": 7, "upcoming_count": 5, "last_sync_at": "..." },
    "searxng": { "reachable": true },
    "lights": { "address": "23:01:02:7D:64:1E", "state": { "on": false, "rgb": [255,255,255], "hex": "#ffffff", "brightness": 60, "mode": "solid", "active_scene": null } },
    "knowledge": { "facts_count": 8, "turns_count": 12 }
  }
  ```
- `POST /api/transcribe` -> accepts multipart field `audio` OR raw audio bytes (with `Content-Type` header); returns `{"text": "...", "stt_ms": 210}`.
- `POST /api/chat` -> JSON `{ "message": "...", "session_id": "...", "voice_mode": true, "speak": true }`
  Returns `text/event-stream` with SSE events:
  - `event: session` -> `{"session_id": "..."}`
  - `event: tool_start` -> `{"id": "...", "name": "...", "arguments": {...}}`
  - `event: tool_result` -> `{"id": "...", "name": "...", "ok": true, "summary": "..."}`
  - `event: delta` -> `{"text": "..."}`
  - `event: audio_chunk` -> `{"seq": 0, "text": "...", "audio_b64": "...", "mime": "audio/wav"}`
  - `event: done` -> `{"turn_id": 1, "text": "...", "tools": [...], "timings": {"llm_ms": 900, "tts_ms": 240, "total_ms": 1140}}`
  - `event: error` -> `{"message": "..."}`
- `POST /api/tts` -> JSON `{ "text": "...", "voice": "bm_george", "speed": 1.0 }` -> `audio/wav` bytes
- `GET /api/voices` -> `{ "current": "bm_george", "speed": 1.0, "voices": [{"id": "bm_george", "name": "George", "accent": "British", "gender": "male"}, ...] }`
- `GET /api/settings` / `PATCH /api/settings` -> `{ "kokoro_voice": "bm_george", "kokoro_speed": 1.0, "auto_speak": true, "persona": "..." }`

### Lights
- `GET /api/lights` -> `{ "state": {"on": false, "rgb": [255,255,255], "hex": "#ffffff", "brightness": 60, "mode": "solid", "active_scene": null}, "scenes": {...}, "modes": ["solid","fade","pulse","rainbow","strobe","flow"], "colours": [{"name":"white","hex":"#ffffff"}, ...] }`
- `POST /api/lights` -> JSON `{ "action": "on|off|colour|brightness|mode|scene|save_scene", "colour"?: "...", "brightness"?: 80, "mode"?: "...", "scene"?: "..." }` -> `{ "ok": true, "message": "...", "state": {...} }`

### FOL Schoolwork
- `GET /api/fol/summary` -> `{ "available": true, "last_sync_at": "...", "courses": [...], "upcoming": [...], "announcements": [...], "grades_summary": [...] }`
- `GET /api/fol/course/{course_id}` -> `{ "course": {...}, "modules": [...], "assignments": [...], "quizzes": [...], "grades": [...], "announcements": [...] }`
- `POST /api/fol/topic-content` -> JSON `{ "course_id": "...", "topic_id": "..." }` -> `{ "title": "...", "kind": "...", "text": "...", "url": "..." }`

### Persistent Knowledge & History
- `GET /api/knowledge` -> `{ "facts": ["..."] }`
- `POST /api/knowledge` -> JSON `{ "fact": "..." }` -> `{ "ok": true, "facts": ["..."] }`
- `DELETE /api/knowledge` -> JSON `{ "fact": "..." }` -> `{ "ok": true, "facts": ["..."] }`
- `GET /api/history?q=&limit=40` -> `{ "turns": [{"id": 1, "session_id": "...", "at": "...", "user_text": "...", "assistant_text": "...", "tools": [...], "mode": "voice"}] }`
- `DELETE /api/history/{id}` -> `{ "ok": true }`
- `DELETE /api/history` -> `{ "ok": true, "deleted": 10 }`

## Module Interfaces (Internal Python Contracts)

### `gxbrain.tools.registry`
- `class Tier(Enum): READ = "read"; ACT = "act"`
- `class ToolError(Exception): pass`
- `@dataclass class Tool: name: str; description: str; parameters: dict; tier: Tier; run: Callable[[dict], Awaitable[str]]`
- `class ToolRegistry:`
  - `register(tool: Tool) -> None`
  - `openai_schemas() -> list[dict]` (returns `[{"type": "function", "function": {"name", "description", "parameters"}}]`)
  - `async execute(name: str, arguments: dict) -> tuple[bool, str]` (catches `ToolError` and unexpected exceptions gracefully, truncates huge outputs to 6000 chars)

### `gxbrain.voice.kokoro_tts.KokoroTTS`
- `__init__(self, model_dir: Path, default_voice: str = "bm_george")`
- `async ensure_loaded(self) -> None`
- `def is_ready(self) -> bool`
- `def list_voices(self) -> list[dict]` (`[{"id", "name", "accent", "gender"}]`)
- `async synthesize(self, text: str, voice: str | None = None, speed: float = 1.0) -> bytes` (returns 24kHz mono WAV bytes)

### `gxbrain.voice.stt.WhisperSTT`
- `__init__(self, model_name: str = "base.en", device: str = "cpu", compute_type: str = "int8")`
- `async ensure_loaded(self) -> None`
- `def is_ready(self) -> bool`
- `async transcribe(self, audio_bytes: bytes, content_type: str = "audio/webm") -> str`
