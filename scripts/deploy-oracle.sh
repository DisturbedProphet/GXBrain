#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'HELP'
Usage: deploy-oracle.sh [ubuntu@ORACLE_IP]

ORACLE_HOST can supply the SSH destination. ORACLE_DOMAIN defaults to the
IPv4 address with dashes and a .sslip.io suffix. For an SSH hostname or alias,
set ORACLE_DOMAIN explicitly. Run oracle-provision.sh on the host first.
HELP
}

case "${1:-}" in -h|--help) usage; exit 0 ;; esac
destination="${1:-${ORACLE_HOST:-}}"
if [ "$#" -gt 1 ] || [[ ! "$destination" =~ ^([a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?[a-zA-Z0-9][a-zA-Z0-9.-]*$ ]]; then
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

root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
workdir="$(mktemp -d)"
remote_upload=
cleanup() {
  rm -rf -- "$workdir"
  if [ -n "$remote_upload" ]; then
    ssh -o BatchMode=yes "$destination" "rm -rf -- '$remote_upload'" || true
  fi
}
trap cleanup EXIT

echo "Building GXBrain frontend"
mkdir -p "$workdir/frontend/dist"
(
  cd "$root_dir/frontend"
  if [ ! -x node_modules/.bin/vite ]; then
    if [ -f package-lock.json ]; then
      npm ci --no-audit --no-fund
    else
      npm install --no-audit --no-fund --no-package-lock
    fi
  fi
  VITE_BACKEND_MODE=1 npm run build -- --outDir "$workdir/frontend/dist" --emptyOutDir
)

COPYFILE_DISABLE=1 tar -czf "$workdir/release.tar.gz" \
  --exclude='__pycache__' --exclude='*.pyc' --exclude='.DS_Store' \
  -C "$root_dir" backend/pyproject.toml backend/gxbrain \
  -C "$workdir" frontend/dist

remote_candidate="$(ssh -o BatchMode=yes "$destination" 'mktemp -d /tmp/gxbrain-upload.XXXXXXXXXX')"
if [[ ! "$remote_candidate" =~ ^/tmp/gxbrain-upload\.[a-zA-Z0-9]+$ ]]; then
  echo "SSH did not return the expected upload path." >&2
  exit 1
fi
remote_upload="$remote_candidate"
scp -o BatchMode=yes "$workdir/release.tar.gz" "$destination:$remote_upload/release.tar.gz"

echo "Installing GXBrain on $destination"
ssh -o BatchMode=yes "$destination" "sudo -n bash -s -- '$remote_upload/release.tar.gz'" <<'REMOTE'
set -euo pipefail
umask 022
archive="$1"
app=/opt/gxbrain
python="$app/.venv/bin/python"
test -x "$python"
test -f /etc/systemd/system/gxbrain.service
exec 9>/run/lock/gxbrain-deploy.lock
flock 9

check_privacy() {
  local plaintext
  plaintext="$(find /var/lib/gxbrain \( -name 'knowledge.md' -o -name 'memory.db' -o -name 'memory.db-*' -o -name 'scenes.json' \) -print)"
  if [ -n "$plaintext" ]; then
    echo "Privacy check failed. Found plaintext vault files:" >&2
    printf '%s\n' "$plaintext" >&2
    return 1
  fi
}
check_privacy

release="$(mktemp -d "$app/releases/release.XXXXXXXXXX")"
previous="$(readlink "$app/current" || true)"
activated=false
installed=false
change_release() {
  ln -sfn "$1" "$app/.current-next"
  mv -Tf "$app/.current-next" "$app/current"
}
rollback() {
  local status=$?
  trap - EXIT
  if [ "$status" -eq 0 ]; then return; fi
  set +e
  if "$activated"; then
    echo "Deployment failed. Restoring the previous release." >&2
    systemctl stop gxbrain.service
    if [ -n "$previous" ]; then
      change_release "$previous"
    else
      rm -f "$app/current"
    fi
  fi
  if "$installed" && [ -n "$previous" ]; then
    "$python" -m pip install --no-cache-dir --editable "$previous/backend"
  elif "$installed"; then
    "$python" -m pip uninstall -y gxbrain
  fi
  if "$activated" && [ -n "$previous" ]; then
    systemctl start gxbrain.service || echo "GXBrain rollback failed to start." >&2
  fi
  rm -rf -- "$release"
  exit "$status"
}
trap rollback EXIT

tar -xzf "$archive" -C "$release" --no-same-owner --no-same-permissions
chmod 0755 "$release"
test -s "$release/frontend/dist/index.html"
installed=true
"$python" -m pip install --no-cache-dir --editable "$release/backend"
change_release "$release"
activated=true
systemctl restart gxbrain.service
status=000
for attempt in {1..30}; do
  status="$(curl -s --max-time 3 -o /dev/null -w '%{http_code}' http://127.0.0.1:47840/api/health)" || true
  if [ "$status" = 200 ]; then break; fi
  sleep 2
done
if [ "$status" != 200 ]; then
  echo "Loopback health check failed (HTTP $status). Inspect sudo journalctl -u gxbrain.service." >&2
  exit 1
fi
status="$(curl -sS --max-time 3 -o /dev/null -w '%{http_code}' http://127.0.0.1:47840/api/status)"
if [ "$status" != 401 ]; then
  echo "Loopback authentication check failed (HTTP $status, expected 401)." >&2
  exit 1
fi
check_privacy
printf '%s\n' "Loopback /api/health: HTTP 200" \
  "Privacy check passed: no plaintext knowledge.md, memory.db, or scenes.json under /var/lib/gxbrain."
trap - EXIT

for old in "$app"/releases/release.*; do
  if [ -d "$old" ] && [ "$old" != "$release" ] && [ "$old" != "$previous" ]; then
    rm -rf -- "$old"
  fi
done
REMOTE

origin="https://$domain"
status=000
for attempt in {1..12}; do
  status="$(curl -s --max-time 5 -o /dev/null -w '%{http_code}' "$origin/api/health")" || true
  if [ "$status" = 200 ]; then break; fi
  sleep 5
done
if [ "$status" != 200 ]; then
  echo "GXBrain passed loopback checks, but public /api/health returned $status (expected 200). Check DNS, TLS and OCI ingress." >&2
  exit 1
fi
echo "Public /api/health: HTTP 200"
status="$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' "$origin/api/status")"
if [ "$status" != 401 ]; then
  echo "Public unauthenticated /api/status returned $status (expected 401)." >&2
  exit 1
fi
echo "Public unauthenticated /api/status: HTTP 401"
echo "GXBrain is available at $origin"
