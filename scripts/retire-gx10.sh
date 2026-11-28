#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'HELP'
Usage: retire-gx10.sh [--yes]

GX10_HOST defaults to gaustin@192.168.68.62. GXBRAIN_PORT defaults to 47840.
Stops GXBrain, removes its HTTPS :8443 Funnel route, then overwrites and
removes ~/.local/share/gxbrain and ~/gxbrain on the remote host. This is
irreversible. Snapshots, backups, and SSD remapping may retain older copies.
HELP
}

confirmed=false
while [ "$#" -gt 0 ]; do
  case "$1" in
    --yes) confirmed=true ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
  shift
done
destination="${GX10_HOST:-gaustin@192.168.68.62}"
port="${GXBRAIN_PORT:-47840}"
if [[ ! "$destination" =~ ^[a-zA-Z0-9_][a-zA-Z0-9_.-]*@[a-zA-Z0-9][a-zA-Z0-9.-]*$ ]] ||
   [[ ! "$port" =~ ^[1-9][0-9]{0,4}$ ]] || [ "$port" -gt 65535 ]; then
  echo "Expected GX10_HOST=user@hostname and a valid GXBRAIN_PORT." >&2
  exit 2
fi
if ! "$confirmed"; then
  if [ ! -t 0 ]; then
    echo "Interactive confirmation requires a terminal. Use --yes to confirm explicitly." >&2
    exit 2
  fi
  echo "GXBrain and its two data directories will be permanently removed from $destination."
  read -r -p 'Type retire to continue: ' answer
  if [ "$answer" != retire ]; then
    echo "Retirement cancelled."
    exit 1
  fi
fi

ssh -o BatchMode=yes "$destination" "bash -s -- '$port'" <<'REMOTE'
set -euo pipefail
port="$1"
if [ "$(id -u)" -eq 0 ]; then
  echo "Connect as the GXBrain account on GX10." >&2
  exit 1
fi
home="$(cd -P -- "$HOME" && pwd)"
[[ "$home" == /* && "$home" != / ]]
paths=("$home/.local/share/gxbrain" "$home/gxbrain")
user_unit="$home/.config/systemd/user/gxbrain.service"
system_unit=/etc/systemd/system/gxbrain.service

for dir in "${paths[@]}"; do
  if [ ! -e "$dir" ] && [ ! -L "$dir" ]; then continue; fi
  if [ ! -d "$dir" ] || [ "$(realpath -e -- "$dir")" != "$dir" ]; then
    echo "Refusing to overwrite a redirected data directory: $dir" >&2
    exit 1
  fi
  if findmnt -rn -o TARGET | awk -v dir="$dir" '$0 == dir || index($0, dir "/") == 1 { found=1 } END { exit !found }'; then
    echo "Refusing to overwrite a mount under $dir." >&2
    exit 1
  fi
  if [ -n "$(find "$dir" -xdev -type f -links +1 -print -quit)" ]; then
    echo "Refusing to overwrite hard-linked files under $dir." >&2
    exit 1
  fi
done

funnel_targets() {
  python3 -c '
import json
import sys
from urllib.parse import urlsplit

def walk(config, port):
    for host, settings in config.get("Web", {}).items():
        if not host.endswith(":8443"):
            continue
        for path, handler in settings.get("Handlers", {}).items():
            proxy = handler.get("Proxy", "")
            target = urlsplit(proxy if "://" in proxy else "//" + proxy)
            if target.hostname in {"127.0.0.1", "localhost", "::1"} and target.port == port:
                print(path)
    for child in config.get("Foreground", {}).values():
        walk(child, port)

walk(json.load(sys.stdin) or {}, int(sys.argv[1]))
' "$port"
}

socket="$home/.local/share/fol-tailscale/tailscaled.sock"
if [ -S "$socket" ]; then
  tailscale=(tailscale --socket="$socket")
  if config="$("${tailscale[@]}" funnel status --json)"; then
    targets="$(printf '%s' "$config" | funnel_targets)"
    if [ -n "$targets" ]; then
      # This is the root mount created by deploy-gx10.sh. Keep all other routes.
      if [ "$targets" != / ]; then
        echo "Unexpected GXBrain Funnel mounts on :8443. Inspect the Funnel configuration." >&2
        exit 1
      fi
      "${tailscale[@]}" funnel --bg --https=8443 "$port" off
      config="$("${tailscale[@]}" funnel status --json)"
      if [ -n "$(printf '%s' "$config" | funnel_targets)" ]; then
        echo "GXBrain Funnel route still exists." >&2
        exit 1
      fi
    fi
  elif pgrep -x tailscaled >/dev/null; then
    echo "Could not inspect the fol-tailscale Funnel socket." >&2
    exit 1
  fi
fi

user_state="$(systemctl --user show --property=LoadState --value gxbrain.service || true)"
test -n "$user_state"
if [ "$user_state" != not-found ]; then
  systemctl --user disable --now gxbrain.service
fi
if [ -e "$user_unit" ] || [ -L "$user_unit" ]; then
  rm -f -- "$user_unit"
  systemctl --user daemon-reload
fi

system_state="$(systemctl show --property=LoadState --value gxbrain.service || true)"
test -n "$system_state"
if [ "$system_state" != not-found ]; then
  sudo -n systemctl disable --now gxbrain.service
fi
if [ -e "$system_unit" ] || [ -L "$system_unit" ]; then
  sudo -n rm -f -- "$system_unit"
  sudo -n systemctl daemon-reload
fi

if pgrep -af '(^|[ /])gxbrain([ ./:]|$)' || [ -n "$(ss -H -ltn "sport = :$port")" ]; then
  echo "GXBrain processes or listeners remain. Data directories were preserved." >&2
  exit 1
fi

for dir in "${paths[@]}"; do
  if [ -d "$dir" ]; then
    find "$dir" -xdev -type f -exec shred --remove=unlink --zero -- {} +
    rm -rf --one-file-system -- "$dir"
  fi
done

for path in "${paths[@]}" "$user_unit" "$system_unit"; do
  if [ -e "$path" ] || [ -L "$path" ]; then
    echo "GXBrain path still exists: $path" >&2
    exit 1
  fi
done
if systemctl --user is-active --quiet gxbrain.service ||
   systemctl is-active --quiet gxbrain.service ||
   pgrep -af '(^|[ /])gxbrain([ ./:]|$)' ||
   [ -n "$(ss -H -ltn "sport = :$port")" ]; then
  echo "GXBrain runtime still exists." >&2
  exit 1
fi
echo "Verified that GXBrain is gone from GX10: service stopped, no process or listener, and both directories removed."
REMOTE
