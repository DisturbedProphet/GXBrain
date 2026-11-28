#!/usr/bin/env bash
set -euo pipefail

GX10_HOST="${GX10_HOST:-gaustin@192.168.68.62}"
REMOTE_DIR="${REMOTE_DIR:-/home/gaustin/gxbrain}"
DATA_DIR="${DATA_DIR:-/home/gaustin/.local/share/gxbrain}"
GXBRAIN_PORT="${GXBRAIN_PORT:-47840}"
FUNNEL_PORT="${FUNNEL_PORT:-8443}"
FUNNEL_ORIGIN="${FUNNEL_ORIGIN:-https://fol-gx10.tailf130cb.ts.net:${FUNNEL_PORT}}"
TS_SOCKET='$HOME/.local/share/fol-tailscale/tailscaled.sock'

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "[GXBrain GX10] Building mobile PWA frontend..."
(
  cd "$ROOT_DIR/frontend"
  if [ ! -d node_modules ]; then
    npm ci --no-audit --no-fund || npm install --no-audit --no-fund
  fi
  VITE_BACKEND_MODE=1 npm run build
)

echo "[GXBrain GX10] Preparing remote directories on $GX10_HOST..."
ssh -4 "$GX10_HOST" "mkdir -p '$REMOTE_DIR/backend' '$REMOTE_DIR/dist' '$DATA_DIR/models/kokoro' ~/.config/systemd/user"

echo "[GXBrain GX10] Syncing backend & frontend dist to $GX10_HOST:$REMOTE_DIR..."
rsync -az --delete \
  --exclude '__pycache__' \
  --exclude '*.pyc' \
  --exclude '.pytest_cache' \
  --exclude '.venv' \
  "$ROOT_DIR/backend/" "$GX10_HOST:$REMOTE_DIR/backend/"

rsync -az --delete \
  "$ROOT_DIR/frontend/dist/" "$GX10_HOST:$REMOTE_DIR/dist/"

echo "[GXBrain GX10] Ensuring Python venv, dependencies, and Kokoro-82M ONNX models..."
ssh -4 "$GX10_HOST" "
set -euo pipefail
if [ ! -d '$REMOTE_DIR/.venv' ]; then
  python3 -m venv '$REMOTE_DIR/.venv'
fi
'$REMOTE_DIR/.venv/bin/pip' install -q -e '$REMOTE_DIR/backend'

mkdir -p '$DATA_DIR/models/kokoro'
cd '$DATA_DIR/models/kokoro'
if [ ! -f kokoro-v1.0.int8.onnx ]; then
  curl -fSL -o kokoro-v1.0.int8.onnx.tmp https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.int8.onnx
  mv kokoro-v1.0.int8.onnx.tmp kokoro-v1.0.int8.onnx
fi
if [ ! -f voices-v1.0.bin ]; then
  curl -fSL -o voices-v1.0.bin.tmp https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin
  mv voices-v1.0.bin.tmp voices-v1.0.bin
fi
"

echo "[GXBrain GX10] Installing systemd user service (gxbrain.service)..."
ssh -4 "$GX10_HOST" "cat > ~/.config/systemd/user/gxbrain.service <<'UNIT'
[Unit]
Description=GXBrain Personal Voice AI Assistant PWA Server
After=network-online.target fol-server.service room-brain-searxng.service
Wants=fol-server.service room-brain-searxng.service

[Service]
WorkingDirectory=$REMOTE_DIR/backend
Environment=PATH=/home/gaustin/.local/bin:/usr/local/bin:/usr/bin:/bin
Environment=PYTHONUNBUFFERED=1
Environment=GXBRAIN_HOST=127.0.0.1
Environment=GXBRAIN_PORT=$GXBRAIN_PORT
Environment=GXBRAIN_DATA_DIR=$DATA_DIR
Environment=GXBRAIN_STATIC_DIR=$REMOTE_DIR/dist
Environment=GXBRAIN_CLAUDE_URL=
Environment=GXBRAIN_CLAUDE_BIN=/home/gaustin/.local/bin/claude
Environment=GXBRAIN_CLAUDE_TOKEN_FILE=$DATA_DIR/claude-oauth.token
Environment=GXBRAIN_FOL_DATA_DIR=/home/gaustin/.local/share/fol-server
Environment=GXBRAIN_FOL_URL=http://127.0.0.1:47832
Environment=GXBRAIN_SEARXNG_URL=http://127.0.0.1:8888
Environment=GXBRAIN_LIGHT_ADDRESS=23:01:02:7D:64:1E
Environment=GXBRAIN_ROOMBRAIN_FACTS=/home/gaustin/room-brain/data/facts.md
Environment=GXBRAIN_KOKORO_DIR=$DATA_DIR/models/kokoro
Environment=GXBRAIN_STT_MODEL=base.en
ExecStart=$REMOTE_DIR/.venv/bin/python -m gxbrain.main
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
UNIT
systemctl --user daemon-reload
systemctl --user enable --now gxbrain.service
systemctl --user restart gxbrain.service
sleep 2
systemctl --user is-active gxbrain.service
curl -fsS http://127.0.0.1:$GXBRAIN_PORT/api/health
echo ''
echo '[GXBrain GX10] Configuring isolated userspace Tailscale Funnel on :$FUNNEL_PORT...'
tailscale --socket=\"$TS_SOCKET\" funnel --bg --https=$FUNNEL_PORT $GXBRAIN_PORT
tailscale --socket=\"$TS_SOCKET\" funnel status
echo ''
echo '=== PAIRING TOKEN ==='
cat '$DATA_DIR/auth-token.txt'
echo ''
"

echo "[GXBrain GX10] Verifying public HTTPS Funnel endpoint ($FUNNEL_ORIGIN)..."
curl -fsS "$FUNNEL_ORIGIN/api/health"
echo ""
HTTP_CODE="$(curl -s -o /dev/null -w '%{http_code}' "$FUNNEL_ORIGIN/api/status")"
echo "[GXBrain GX10] Unauthenticated /api/status HTTP code: $HTTP_CODE (expected 401)"
echo "[GXBrain GX10] Deployment complete! Public URL: $FUNNEL_ORIGIN"
