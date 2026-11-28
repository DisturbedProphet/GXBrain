#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'HELP'
Usage: oracle-provision.sh [ubuntu@ORACLE_IP] [--with-fol]

ORACLE_HOST can supply the SSH destination. ORACLE_DOMAIN defaults to the
IPv4 address with dashes and a .sslip.io suffix. For an SSH hostname or alias,
set ORACLE_DOMAIN explicitly. Use an existing Ubuntu 24.04 Oracle Always Free VM.
Allow TCP 22 (from your SSH source), 80 and 443 in its OCI security list or NSG.

--with-fol prints sealed credential setup instructions for FOL_URL/FOL_TOKEN.
The provisioning script does not copy either value to the VM.
HELP
}

destination=
with_fol=false
while [ "$#" -gt 0 ]; do
  case "$1" in
    --with-fol) with_fol=true ;;
    -h|--help) usage; exit 0 ;;
    -*) usage >&2; exit 2 ;;
    *)
      if [ -n "$destination" ]; then usage >&2; exit 2; fi
      destination="$1"
      ;;
  esac
  shift
done
destination="${destination:-${ORACLE_HOST:-}}"
if [[ ! "$destination" =~ ^([a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?[a-zA-Z0-9][a-zA-Z0-9.-]*$ ]]; then
  usage >&2
  exit 2
fi
if [[ "$destination" != *@* ]]; then destination="ubuntu@$destination"; fi
ip_or_host="${destination##*@}"
domain="${ORACLE_DOMAIN:-}"
if [ -z "$domain" ] && [[ "$ip_or_host" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
  domain="${ip_or_host//./-}.sslip.io"
fi
if [[ ! "$domain" =~ ^([a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?\.)+[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?$ ]]; then
  echo "Set ORACLE_DOMAIN to a public DNS hostname." >&2
  exit 2
fi

echo "Provisioning $destination for https://$domain"
ssh -o BatchMode=yes "$destination" "sudo -n bash -s -- '$domain'" <<'REMOTE'
set -euo pipefail
domain="$1"
. /etc/os-release
if [ "$ID" != ubuntu ] || [ "$VERSION_ID" != 24.04 ]; then
  echo "This provisioner requires Ubuntu 24.04." >&2
  exit 1
fi
if [ "$(uname -m)" != aarch64 ]; then
  echo "This provisioner expects an Oracle Ampere ARM64 (aarch64) VM." >&2
  exit 1
fi
mem_kb="$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)"
if [ "${mem_kb:-0}" -lt 4000000 ]; then
  echo "GXBrain (Kokoro + Whisper + SearXNG) requires at least 4 GB RAM (use Oracle VM.Standard.A1.Flex)." >&2
  exit 1
fi
if [ "$(findmnt -n -o FSTYPE --target /run)" != tmpfs ]; then
  echo "/run must be backed by tmpfs." >&2
  exit 1
fi

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y ca-certificates caddy curl ffmpeg git iptables openssl podman python3.12-venv ufw

ufw default deny incoming
ufw default allow outgoing
ufw allow 22/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw --force enable

# OCI images may have INPUT rejects loaded by netfilter-persistent. Keep their
# existing rules and restore only these two exceptions after both boot loaders.
cat > /etc/systemd/system/gxbrain-oracle-firewall.service <<'UNIT'
[Unit]
Description=Allow GXBrain HTTP and HTTPS through the OCI image firewall
After=ufw.service netfilter-persistent.service
Before=caddy.service

[Service]
Type=oneshot
ExecStart=/bin/sh -ec 'for port in 80 443; do /usr/sbin/iptables -w -C INPUT -p tcp -m tcp --dport "$$port" -m comment --comment gxbrain-oci -j ACCEPT || /usr/sbin/iptables -w -I INPUT 1 -p tcp -m tcp --dport "$$port" -m comment --comment gxbrain-oci -j ACCEPT; done'
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable gxbrain-oracle-firewall.service
systemctl restart gxbrain-oracle-firewall.service

if ! command -v node >/dev/null 2>&1 || [[ "$(node --version)" != v22.* ]]; then
  node_setup="$(mktemp)"
  trap 'rm -f -- "$node_setup"' EXIT
  curl -fsSL --retry 3 https://deb.nodesource.com/setup_22.x -o "$node_setup"
  bash "$node_setup"
  apt-get install -y nodejs
  rm -f -- "$node_setup"
  trap - EXIT
fi
if ! command -v claude >/dev/null 2>&1 || ! claude --version >/dev/null 2>&1; then
  npm install --global --no-audit --no-fund @anthropic-ai/claude-code
fi
claude_bin="$(command -v claude)"
"$claude_bin" --version

if ! id gxbrain >/dev/null 2>&1; then
  useradd --system --user-group --shell /usr/sbin/nologin --home-dir /var/lib/gxbrain gxbrain
fi
install -d -o root -g root -m 0755 /opt/gxbrain /opt/gxbrain/releases
install -d -o gxbrain -g gxbrain -m 0700 /var/lib/gxbrain /var/lib/gxbrain/model-cache
install -d -o root -g root -m 0755 /opt/gxbrain/models/kokoro
if [ ! -x /opt/gxbrain/.venv/bin/python ]; then
  python3.12 -m venv /opt/gxbrain/.venv
fi
/opt/gxbrain/.venv/bin/python -m pip install --no-cache-dir kokoro-onnx faster-whisper aiohttp 'pypdf[crypto]' cryptography numpy

for model in kokoro-v1.0.int8.onnx voices-v1.0.bin; do
  path="/opt/gxbrain/models/kokoro/$model"
  if [ ! -s "$path" ]; then
    curl -fSL --retry 3 "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/$model" -o "$path.part"
    chmod 0644 "$path.part"
    mv -f "$path.part" "$path"
  fi
done

# Host networking keeps the service on loopback without creating port forwards
# or adding container firewall rules that could bypass ufw.
searxng_image=ghcr.io/searxng/searxng:2026.11.23-a7163d091
podman image exists "$searxng_image" || podman pull "$searxng_image"
install -d -o 977 -g 977 -m 0700 /etc/gxbrain-searxng
if [ ! -s /etc/gxbrain-searxng/settings.yml ]; then
  (
    umask 077
    cat > /etc/gxbrain-searxng/settings.yml <<YAML
use_default_settings: true
server:
  bind_address: "127.0.0.1"
  port: 8888
  secret_key: "$(openssl rand -hex 32)"
  limiter: false
  public_instance: false
search:
  formats: [html, json]
YAML
  )
fi
chown 977:977 /etc/gxbrain-searxng/settings.yml
chmod 0600 /etc/gxbrain-searxng/settings.yml
cat > /etc/systemd/system/searxng.service <<UNIT
[Unit]
Description=GXBrain loopback SearXNG
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=/usr/bin/podman run --rm --replace --name gxbrain-searxng --user 977:977 --network host --tmpfs /var/cache/searxng:rw,mode=0700,uid=977,gid=977 -e GRANIAN_HOST=127.0.0.1 -e GRANIAN_PORT=8888 -v /etc/gxbrain-searxng:/etc/searxng:ro ${searxng_image}
ExecStop=/usr/bin/podman stop --ignore -t 10 gxbrain-searxng
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT

cat > /etc/systemd/system/gxbrain.service <<UNIT
[Unit]
Description=GXBrain personal voice assistant
After=network-online.target searxng.service
Wants=network-online.target searxng.service
ConditionPathExists=/opt/gxbrain/current/backend/pyproject.toml

[Service]
Type=simple
User=gxbrain
Group=gxbrain
WorkingDirectory=/opt/gxbrain/current/backend
Environment=HOME=/var/lib/gxbrain
Environment=TMPDIR=/run/gxbrain
Environment=CLAUDE_CONFIG_DIR=/run/gxbrain/claude
Environment=HF_HOME=/var/lib/gxbrain/model-cache
Environment=PYTHONUNBUFFERED=1
Environment=PYTHONDONTWRITEBYTECODE=1
Environment=GXBRAIN_HOST=127.0.0.1
Environment=GXBRAIN_PORT=47840
Environment=GXBRAIN_DATA_DIR=/var/lib/gxbrain
Environment=GXBRAIN_STATIC_DIR=/opt/gxbrain/current/frontend/dist
Environment=GXBRAIN_KOKORO_DIR=/opt/gxbrain/models/kokoro
Environment=GXBRAIN_CLAUDE_BIN=$claude_bin
Environment=DISABLE_AUTOUPDATER=1
Environment=CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
Environment=GXBRAIN_SEARXNG_URL=http://127.0.0.1:8888
Environment=GXBRAIN_LIGHTS_MODE=client
Environment=GXBRAIN_E2EE_REQUIRED=1
RuntimeDirectory=gxbrain
RuntimeDirectoryMode=0700
UMask=0077
ExecStart=/opt/gxbrain/.venv/bin/python -m gxbrain.main
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/gxbrain /run/gxbrain
LimitCORE=0

[Install]
WantedBy=multi-user.target
UNIT

caddy_config="$(mktemp)"
trap 'rm -f -- "$caddy_config"' EXIT
cat > "$caddy_config" <<CADDY
$domain {
  tls {
    protocols tls1.3
  }
  header Strict-Transport-Security "max-age=31536000"
  reverse_proxy 127.0.0.1:47840 {
    flush_interval -1
    header_up X-Forwarded-Proto {scheme}
    header_up X-Forwarded-Host {host}
  }
}
CADDY
caddy validate --config "$caddy_config" --adapter caddyfile
install -m 0644 "$caddy_config" /etc/caddy/Caddyfile
systemctl daemon-reload
systemctl enable --now caddy
systemctl reload caddy
systemctl enable searxng.service gxbrain.service
systemctl restart searxng.service

for attempt in {1..30}; do
  if curl -fsS --max-time 2 http://127.0.0.1:8888/healthz >/dev/null; then
    exit 0
  fi
  sleep 2
done
echo "SearXNG did not become healthy. Inspect: sudo journalctl -u searxng.service" >&2
exit 1
REMOTE

echo "Provisioned https://$domain. Next steps:"
echo "  1. Deploy GXBrain:  ./scripts/deploy-oracle.sh $destination"
echo "  2. Read pairing token on VPS:"
echo "       ssh $destination 'sudo cat /var/lib/gxbrain/auth-token.txt'"
echo "  3. Seal your Claude OAuth token (and optional FOL URL/token) into AES-256-GCM RAM-unlocked secrets:"
echo "       curl -fsS -H \"Authorization: Bearer <PAIRING_TOKEN>\" -H \"Content-Type: application/json\" \\"
echo "         -d '{\"passphrase\":\"<STRONG_PASS>\",\"secrets\":{\"claude_oauth_token\":\"sk-ant-...\",\"fol_url\":\"https://...\",\"fol_token\":\"...\"}}' \\"
echo "         https://$domain/api/secrets/seal"
echo "  Note: After a VPS reboot or service restart, unlock server secrets once in Memory -> Status."
