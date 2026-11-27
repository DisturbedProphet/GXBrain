# GXBrain

Personal iPhone 11 mobile PWA voice AI assistant powered by **Claude Haiku 5.5** (via your Claude account), **Kokoro-82M ONNX** TTS and **Faster-Whisper** STT running natively on the GX10, with room lights control, full FanshaweOnline (FOL) schoolwork & content access, SearXNG web/news search, and persistent knowledge.

## Architecture

- **Backend** ([backend/gxbrain/](backend/gxbrain/)): Python `aiohttp` server (`127.0.0.1:47840`), token-paired `HttpOnly; Secure; SameSite=Lax` cookie auth with styled iOS standalone Pair page, SSE streaming chat + sentence-by-sentence Kokoro WAV audio streaming, Claude Haiku 5.5 Mac bridge client (`127.0.0.1:8798`) with local CLI fallback, Faster-Whisper STT, KeepSmile KS03 BLE light strip controller, live FOL snapshot + topic-content proxy (`127.0.0.1:47832`), SearXNG + Wikipedia search + SSRF-safe page reader, SQLite FTS5 conversation history, and editable `knowledge.md`.
- **Frontend** ([frontend/](frontend/)): React + TypeScript + Vite mobile PWA designed around the **Glacier Aperture** aesthetic (neutral dark-grey graphite surfaces, crisp white typography, white-to-light-blue glowing accents and gradients) targeting iPhone 11 (`414×896`) with Mac preview harness at `/iphone.html`.
- **Specs**: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/UI_DESIGN.md](docs/UI_DESIGN.md).

## Deployment (GX10)

```bash
./scripts/deploy-gx10.sh
```

Deploys `gxbrain.service` (`systemd --user`, `127.0.0.1:47840`) and exposes it via the isolated userspace Tailscale Funnel at `https://fol-gx10.tailf130cb.ts.net:8443` (keeping FOL untouched on `:443`).

## Testing

```bash
cd backend && PYTHONPATH=. pytest -v
cd frontend && npm run build
```
