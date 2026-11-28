# GXBrain Oracle VPS, Client-Side E2EE & Hybrid Phone-BLE Contract

This document defines the exact wire protocol shared by `backend/` (Sol-A), `frontend/` (Sol-B), and `ios/` + `scripts/` (Sol-C).

---

## 1. Client-Side Zero-Knowledge E2EE Vault API

All personal records (`facts`, `history`, `scenes`, `settings`) are encrypted **on the client** with WebCrypto `AES-256-GCM` before leaving the device. The VPS stores only opaque ciphertext blobs in SQLite (`/var/lib/gxbrain/vault.db`).

### Crypto Parameters (Client-Side)
- **KDF**: `PBKDF2` with `SHA-256`, `600_000` iterations, 16-byte random salt (base64url).
- **Cipher**: `AES-GCM`, 256-bit key, unique random 12-byte IV per encryption (base64url).
- **AAD**: UTF-8 bytes of `"gxbrain:v1:<namespace>:<item_id>"` (or `"gxbrain:v1:canary"` for the passphrase verification canary).
- **Canary**: Client encrypts fixed string `"gxbrain-vault-ok-v1"` with the derived key and stores `{ salt, iterations, canary_iv, canary_ct }` in `/api/vault/meta`. On future unlocks, decrypting `canary_ct` verifies the passphrase locally without ever transmitting it!

### Vault HTTP Routes (all auth-gated like `/api/*`)
- `GET /api/vault/meta` ->
  - When uninitialized: `{ "initialized": false }`
  - When initialized: `{ "initialized": true, "version": 1, "salt": "<b64>", "iterations": 600000, "canary_iv": "<b64>", "canary_ct": "<b64>", "updated_at": "<iso>" }`
- `PUT /api/vault/meta` -> body `{ "salt": "<b64>", "iterations": 600000, "canary_iv": "<b64>", "canary_ct": "<b64>" }` -> returns stored meta (`200`). Rejects overwrite unless `reset: true`.
- `GET /api/vault/{namespace}` (allowed namespaces: `facts`, `history`, `scenes`, `settings`) ->
  `{ "namespace": "...", "items": [{ "id": "...", "iv": "<b64>", "ciphertext": "<b64>", "updated_at": "<iso>" }] }`
- `PUT /api/vault/{namespace}/{item_id}` ->
  body `{ "iv": "<b64>", "ciphertext": "<b64>" }` -> `{ "ok": true, "id": "...", "updated_at": "<iso>" }`
- `DELETE /api/vault/{namespace}/{item_id}` -> `{ "ok": true }`
- `DELETE /api/vault/{namespace}` -> `{ "ok": true, "deleted": <int> }`

### Client Vault Payloads (Plaintext JSON *before* client encryption)
- `facts` / item `id = "all"`: `{ "facts": ["..."] }`
- `settings` / item `id = "main"`: `{ "kokoro_voice": "...", "kokoro_speed": 1.0, "auto_speak": true, "persona": "..." }`
- `scenes` / item `id = "all"`: `{ "scenes": { "<name>": { "rgb": [r,g,b], "hex": "#rrggbb", "brightness": 80, "mode": "solid" } } }`
- `history` / item `id = "<turn-uuid>"`: `{ "id": "<turn-uuid>", "session_id": "...", "at": "<iso>", "user_text": "...", "assistant_text": "...", "tools": [...], "mode": "voice"|"text" }`

---

## 2. Stateless RAM-Only `/api/chat` & `client_action` SSE Events

### Request Body (`POST /api/chat`)
Backward-compatible with existing fields, plus optional E2EE client-assembled fields:
```json
{
  "message": "Set the lights to ice at 60% and remember my exam is Tuesday",
  "session_id": "abc123",
  "voice_mode": true,
  "speak": true,
  "e2ee_mode": true,
  "ephemeral_facts": ["Gabe takes Computers, Math, Laws..."],
  "recent_turns": [
    { "user_text": "hi", "assistant_text": "Hey, what's up?" }
  ],
  "client_preferences": {
    "kokoro_voice": "am_michael:55,bm_george:30,bm_lewis:15",
    "kokoro_speed": 1.0,
    "persona": "..."
  },
  "light_state": {
    "on": false,
    "rgb": [255, 255, 255],
    "hex": "#ffffff",
    "brightness": 60,
    "mode": "solid",
    "active_scene": null
  },
  "light_scenes": {
    "focus": { "rgb": [255,255,255], "hex": "#ffffff", "brightness": 100, "mode": "solid" }
  }
}
```
When `e2ee_mode: true` (or `GXBRAIN_E2EE_REQUIRED=1` on VPS):
- Server **NEVER** reads or writes plaintext `knowledge.md`, `memory.db`, or `scenes.json`.
- Server uses `ephemeral_facts`, `recent_turns`, `client_preferences`, `light_state`, `light_scenes` strictly in RAM for the duration of the turn and drops them immediately when the stream finishes.
- Server logs **ZERO** prompt text, reply text, or tool contents.

### New SSE Event: `event: client_action`
Emitted whenever a tool must execute on the user's phone (BLE lights or E2EE vault memory mutations):
```json
// Lights action (phone sends KeepSmile 5A/5B frames over local BLE):
{
  "id": "act-1",
  "target": "lights",
  "action": "colour",
  "state": {
    "on": true,
    "rgb": [186, 230, 253],
    "hex": "#bae6fd",
    "brightness": 60,
    "mode": "solid",
    "active_scene": null
  },
  "frames_hex": ["fa0100ef", "a000...", "5f0100f5", "5bf000b5", "5a0001bae6fd003c00a5"],
  "saved_scene": null
}

// Memory remember/forget action (phone mutates & re-encrypts vault):
{
  "id": "act-2",
  "target": "vault",
  "op": "add_fact",
  "fact": "My Laws exam is on Tuesday."
}
{
  "id": "act-3",
  "target": "vault",
  "op": "forget_fact",
  "query": "Laws exam"
}
```

---

## 3. Server Sealed Secrets Envelope (RAM-Unlocked at Boot)

For server-side credentials (`claude_oauth_token`, `fol_url`, `fol_token`) on Oracle VPS:
- Stored encrypted on disk at `<data_dir>/secrets.enc` (AES-256-GCM, PBKDF2-SHA256 600,000 iterations).
- Unlocked into RAM (`/run/gxbrain` or in-memory store) via:
  - `GET /api/secrets/status` -> `{ "sealed": true, "unlocked": true|false, "keys": ["claude_oauth_token", "fol_url", "fol_token"] }`
  - `POST /api/secrets/unlock` -> `{ "passphrase": "..." }` -> `{ "ok": true, "unlocked": true }` (also accepts `GXBRAIN_SECRETS_PASSPHRASE` env var / systemd credential for unattended boot if opted in).
  - `POST /api/secrets/seal` -> `{ "passphrase": "...", "secrets": { ... } }` -> encrypts & persists `secrets.enc` and keeps decrypted copy in RAM only.
- In `/api/status`, include:
  - `"e2ee": { "required": bool, "vault_initialized": bool, "secrets_sealed": bool, "secrets_unlocked": bool }`
  - `"lights": { "mode": "client"|"local_ble", "address": "...", "state": {...} }`

---

## 4. Native iOS Swift Bridge Contract (`window.gxbrainNative`)

When opened inside the thin native Swift shell (`ios/GXBrainApp`), the shell injects `window.gxbrainNative` before document scripts run:

```ts
interface GXBrainNativeBridge {
  readonly platform: 'ios';
  readonly version: string;
  /** Connect to KeepSmile KS03 strip (service/char 0000afd1-0000-1000-8000-00805f9b34fb) and write hex frames in order. */
  sendLightFrames(framesHex: string[], deviceNamePrefix?: string): Promise<{ ok: boolean; deviceName?: string; error?: string }>;
  /** Report Bluetooth authorization/power state on iOS. */
  bluetoothStatus(): Promise<{ state: 'poweredOn' | 'poweredOff' | 'unauthorized' | 'unsupported' | 'unknown'; connectedDevice?: string }>;
  /** Store/read/delete the E2EE vault passphrase in iOS Keychain (Face ID / device passcode protected). */
  keychainGet(key: string): Promise<string | null>;
  keychainSet(key: string, value: string): Promise<boolean>;
  keychainDelete(key: string): Promise<boolean>;
}
```
Under the hood, Swift exposes `window.webkit.messageHandlers.gxbrain` receiving `{ id, method, params }` and resolves pending Promises by calling `window.__gxbrainNativeResolve(id, result, error)`.

---

## 5. KeepSmile KS03 BLE Protocol (Shared by Backend, TypeScript & Swift)

- **Write Characteristic UUID**: `0000afd1-0000-1000-8000-00805f9b34fb` (Service UUID: `0000afd0-0000-1000-8000-00805f9b34fb` — scan also matches device name prefix `KS03` / `KeepSmile` / `ELK-BLEDOM`).
- **Frames** (writeWithoutResponse, 30ms gap between frames):
  - `WAKE_Q`: `FA 01 00 EF`
  - `TIME_SYNC(now)`: `A0 00 (year%100) month day hour minute second ((weekday+1)%7) 00 0A` (Sunday=0, Mon=1..Sat=6)
  - `STATE_Q`: `5F 01 00 F5`
  - `ON`: `5B F0 00 B5`
  - `OFF`: `5B 0F 00 B5`
  - `MODE_RESET`: `5A 0A 0F 03 05 A5`
  - `COLOR(r, g, b, bri)`: `5A 00 01 r g b 00 clamp(bri,1,100) 00 A5`
  - `MODE(modeId, tempo=4)`: `5A 0A F0 modeId (8 - clamp(tempo-1,0,7)) A5`
  - Mode IDs: `solid=0, fade=1, pulse=2, rainbow=3, strobe=4, flow=5`
