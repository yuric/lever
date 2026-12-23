#!/usr/bin/env bash
# Opens a built Lever.app in a throwaway home (HOME, XDG dirs, TMPDIR and LEVER_HOME) and checks that it
# starts its own server from the bundled CLI (no OPENCODE_DESKTOP_CLI_DEV, no `lever` on PATH), and that
# the Board and Settings → Credentials load from that server. Leaves board.png, credentials.png and
# app.log in OUT.
#
#   script/lever/verify-macos-app.sh <Lever.app> [OUT]
#
# A headless --snap never starts the server, so this opens a real window, in the background without
# taking focus, and drives it through Rune's --inspect-socket (JSON-RPC: input, wait, snap, quit). It
# needs a logged-in macOS session, as a developer Mac or a GitHub macOS runner has.
set -euo pipefail

APP=$(cd "${1:?usage: verify-macos-app.sh <Lever.app> [OUT]}" && pwd)
OUT=${2:-$PWD/lever-verify}
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/lever-verify.XXXXXX")
H=$work/home
support="$H/Library/Application Support"
# Rune's inspect `snap` writes only under the app's working directory or temp directory, so the
# screenshots go to the app's TMPDIR and are copied to OUT on exit (OUT may be anywhere, like $RUNNER_TEMP).
snaps=$work/tmp/snaps
mkdir -p "$H" "$snaps"
isolated=(env -i HOME="$H" USER="${USER:-$(id -un)}" LOGNAME="${USER:-$(id -un)}" SHELL=/bin/zsh
  PATH=/usr/bin:/bin:/usr/sbin:/sbin TMPDIR="$work/tmp" LEVER_HOME="$H/.lever"
  XDG_CONFIG_HOME="$H/.config" XDG_DATA_HOME="$H/.local/share" XDG_STATE_HOME="$H/.local/state" XDG_CACHE_HOME="$H/.cache")

# Check the app that was built, not one it updated itself to.
isolated+=(OPENCODE_DISABLE_AUTOUPDATE=1)

# The composer starts in ~/Documents/Default Project; make it a git repository so the board has one.
project="$H/Documents/Default Project"
mkdir -p "$project"
git -C "$project" init -q -b main
git -C "$project" -c user.name=Lever -c user.email=lever@example.invalid commit -q --allow-empty -m init

descendants() { local pid; for pid in $(pgrep -P "$1" || true); do echo "$pid"; descendants "$pid"; done; }
app_pid=
cleanup() {
  set +e # best effort: one failed step must not leave the rest undone
  [ -z "$app_pid" ] || kill "$app_pid" 2>/dev/null || true
  # The background service outlives the app by design, and its connector probes (`gemini --version`, in the
  # throwaway HOME) can outlive the service and write into the home after it is removed. Note the whole
  # tree, stop the service, then end what is left of it.
  tree=$(for pid in $(pgrep -f -- "$work/" || true); do echo "$pid"; descendants "$pid"; done)
  staged=$(find "$support" -path '*/cli/*/lever-cli' -type f 2>/dev/null | head -1)
  [ -z "$staged" ] || "${isolated[@]}" "$staged" service stop > /dev/null 2>&1
  for pid in $tree; do kill "$pid" 2>/dev/null; done
  alive=
  for _ in $(seq 1 20); do
    alive=$(for pid in $tree; do kill -0 "$pid" 2>/dev/null && echo "$pid"; done)
    [ -z "$alive" ] && break
    sleep 0.5
  done
  for pid in $alive; do kill -9 "$pid" 2>/dev/null; done
  cp "$snaps"/*.png "$OUT"/ 2>/dev/null
  rm -rf "$work"
}
trap cleanup EXIT

sock=$work/inspect.sock
"${isolated[@]}" "$APP/Contents/MacOS/Lever" --inspect-socket "$sock" --inspect-background > "$OUT/app.log" 2>&1 &
app_pid=$!
for _ in $(seq 1 120); do [ -S "$sock" ] && break; sleep 0.5; done
[ -S "$sock" ] || { cat "$OUT/app.log" >&2; echo "Lever.app opened no inspect socket" >&2; exit 1; }

# 1. Its own server: the bundled CLI, staged into the app's data folder, running `serve --service`.
server=
for _ in $(seq 1 120); do
  server=$(pgrep -fl -- "$support/.*/cli/.*/lever-cli serve --service" || true)
  [ -n "$server" ] && break
  sleep 0.5
done
[ -n "$server" ] || { cat "$OUT/app.log" >&2; echo "Lever.app started no server from its bundled CLI" >&2; exit 1; }
staged=$(find "$support" -path '*/cli/*/lever-cli' -type f | head -1)
cmp -s "$staged" "$APP/Contents/Resources/lever-cli" || { echo "the running server is not the bundled lever-cli" >&2; exit 1; }
echo "server: pid ${server%% *}, $("${isolated[@]}" "$staged" --version), staged from Contents/Resources/lever-cli"

# 2. The Board and Settings → Credentials, as the server answers them.
cat > "$work/drive.py" <<'PY'
import json, socket, sys, time

sock_path, out = sys.argv[1], sys.argv[2]

def rpc(method, params):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
        s.connect(sock_path)
        s.sendall((json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}) + "\n").encode())
        buf = b""
        while not buf.endswith(b"\n"):
            chunk = s.recv(1 << 16)
            if not chunk:
                break
            buf += chunk
    reply = json.loads(buf)
    if "error" in reply:
        raise RuntimeError(f"{method}: {reply['error'].get('message')}")
    return reply["result"]

def key(name, **mods):
    rpc("input", {"event": {"type": "key", "name": name, **mods}})

def wait_text(text, timeout):
    try:
        return rpc("wait", {"text": text, "timeout": timeout}).get("matched", False)
    except RuntimeError:
        return False

def fail(what, snap):
    rpc("snap", {"path": f"{out}/{snap}"})
    sys.exit(f"{what}; {snap} shows the window")

# A GitHub macOS runner opens the window at 1024x674; use that size everywhere, so a run on a bigger
# screen lays out the same as CI and finds the same problems.
rpc("window.resize", {"width": 1024, "height": 674})

# The board command exists once the plugin has loaded; press it until the columns come back from the server.
deadline = time.time() + 120
while not wait_text("No cards", 5):
    if time.time() > deadline:
        fail("the Board did not load", "board-failed.png")
    key("k", cmd=True, shift=True)
rpc("snap", {"path": f"{out}/board.png"})
print("board: loaded (To do, In progress, In review, Done)")

key("Escape")
key(",", cmd=True)
if not wait_text("Credentials", 15):
    fail("Settings did not open", "settings-failed.png")
# A tap needs the element on screen. At 1024x674 the end of the Settings list is below the fold, so
# wheel over the list (a negative dy scrolls down) until Credentials is inside it.
nav = rpc("find", {"key": "settings-nav-groups-scroll-area"})["match"]["rect"]
for _ in range(10):
    item = rpc("find", {"key": "settings-nav-lever.credentials"})["match"]["rect"]
    if item[1] + item[3] <= nav[1] + nav[3]:
        break
    rpc("input", {"event": {"type": "wheel", "x": nav[0] + nav[2] / 2, "y": nav[1] + nav[3] / 2, "dy": -200}})
    time.sleep(0.3)
rpc("input", {"event": {"type": "tap", "key": "settings-nav-lever.credentials"}})
if not wait_text("No logins yet", 30):
    fail("Settings → Credentials did not load", "credentials-failed.png")
rpc("snap", {"path": f"{out}/credentials.png"})
print("credentials: loaded (empty list from the server)")
rpc("quit", {"confirm": True})
PY
python3 -I "$work/drive.py" "$sock" "$snaps"
for _ in $(seq 1 20); do kill -0 "$app_pid" 2>/dev/null || break; sleep 0.5; done
app_pid=
echo "Lever.app verified; screenshots in $OUT"
