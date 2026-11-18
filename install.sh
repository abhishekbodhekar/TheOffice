#!/usr/bin/env bash
# Installs or updates The Office on macOS or Ubuntu/Debian. Run it from a clone of the repository:
#
#   ./install.sh                 install, or update after a `git pull`
#   ./install.sh --no-service    install only; you start the server yourself
#   ./install.sh --service       also keep it running as a service, without asking
#   ./install.sh --system        Ubuntu/Debian: install into system folders, run by its own user
#   ./install.sh --home          Ubuntu/Debian: install in your home folder (the default), without asking
#   ./install.sh --restore FILE  install, and bring back the office from a backup file (office-<time>.tar.gz)
#   ./install.sh --uninstall     remove the service (the data folder is never touched)
#
# In your home (macOS always; Ubuntu/Debian by default): runs from this folder as you, data in
#   ~/office-data, settings in ~/.the-office/office.env, and a service that keeps it running
#   (launchd at login on macOS; systemd at boot on Linux, which needs sudo once).
# System folders (Ubuntu/Debian with --system): code in /opt/the-office, data in /var/lib/the-office,
#   settings in /etc/the-office/office.env, a systemd service run by the user "office". Uses sudo.
#   Employees then cannot reach your own account's files.
#
# A first install asks for the data folder (home installs), the owner's user name and password, and
# the Claude token (optional). Each shows its default; Enter takes it. All can also be
# given in the environment (CLAUDE_CODE_OAUTH_TOKEN, OFFICE_USER, OFFICE_PASSWORD, OFFICE_PORT,
# OFFICE_HOST, OFFICE_DATA). Nothing secret is printed, and nothing secret goes into the data folder.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE_NEED_MAJOR=22
NODE_NEED_MINOR=18
SERVICE=ask
UNINSTALL=0
WHERE=ask
RESTORE=""
ARGS=("$@")
while [ $# -gt 0 ]; do
  a="$1"; shift
  case "$a" in
    --restore)
      [ $# -gt 0 ] || { echo "--restore needs a backup file" >&2; exit 2; }
      [ -f "$1" ] || { echo "no such backup file: $1" >&2; exit 2; }
      RESTORE="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"; shift ;;
    --service) SERVICE=yes ;;
    --no-service) SERVICE=no ;;
    --uninstall) UNINSTALL=1 ;;
    --system) WHERE=system ;;
    --home) WHERE=home ;;
    -h|--help) sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $a (try --help)" >&2; exit 2 ;;
  esac
done
set -- ${ARGS[@]+"${ARGS[@]}"}

say() { printf '\n== %s\n' "$*"; }
note() { printf '   %s\n' "$*"; }
die() { printf '\nNot done: %s\n' "$*" >&2; exit 1; }

node_ok() {
  command -v node >/dev/null 2>&1 || return 1
  local v major minor
  v="$(node -v | sed 's/^v//')"; major="${v%%.*}"; minor="${v#*.}"; minor="${minor%%.*}"
  [ "$major" -gt "$NODE_NEED_MAJOR" ] || { [ "$major" -eq "$NODE_NEED_MAJOR" ] && [ "$minor" -ge "$NODE_NEED_MINOR" ]; }
}

# The value of KEY in an env file, or nothing.
env_get() { [ -r "$1" ] && sed -n "s/^$2=//p" "$1" | tail -1 | sed "s/^'\\(.*\\)'\$/\\1/" || true; }

# One line of the settings file, the value in single quotes: a shell and systemd both read that.
env_line() {
  if [ "$(uname -s)" = Darwin ]; then printf "%s='%s'\n" "$1" "$(printf '%s' "$2" | sed "s/'/'\\\\''/g")"
  else
    case "$2" in *"'"*) die "on Linux the value of $1 may not contain a single quote (')" ;; esac
    printf "%s='%s'\n" "$1" "$2"
  fi
}

# The data folder. Kept when it is already known (the environment, or the settings file of an earlier install);
# asked on a first install, with the default shown. Sets DATA.
#   pick_data KNOWN DEFAULT
pick_data() {
  DATA="$1"
  if [ -z "$DATA" ]; then
    DATA="$2"
    if [ -t 0 ]; then
      local reply
      read -r -p "   Data folder, where the office keeps everything [$2]: " reply
      DATA="${reply:-$2}"
    fi
  else note "Data folder: $DATA"
  fi
  case "$DATA" in "~") DATA="$HOME" ;; "~/"*) DATA="$HOME/${DATA#\~/}" ;; esac
  case "$DATA" in /*) ;; *) DATA="$PWD/$DATA" ;; esac
}

# Ask for what is missing. Sets TOKEN, OWNER, PASSWORD. Never prints a secret.
ask_secrets() {
  local file="$1" need_password="$2" reply
  TOKEN="${CLAUDE_CODE_OAUTH_TOKEN:-$(env_get "$file" CLAUDE_CODE_OAUTH_TOKEN)}"
  OWNER="${OFFICE_USER:-$(env_get "$file" OFFICE_USER)}"; OWNER="${OWNER:-owner}"
  PASSWORD="${OFFICE_PASSWORD:-$(env_get "$file" OFFICE_PASSWORD)}"
  if [ -z "$TOKEN" ] && [ -t 0 ]; then
    note "The Claude plan token, only needed for employees that run as SDK. Make one with: claude setup-token   (Enter to skip; you can save it in Settings later)"
    read -r -s -p "   Token: " TOKEN; echo
  fi
  if [ "$need_password" = 0 ]; then
    note "This office already has an owner's login; it is kept. Change the password in the browser, under Settings."
  elif [ -n "$PASSWORD" ]; then
    note "Using the owner's user name ($OWNER) and password already set in $file or the environment."
    note "To be asked again, remove the OFFICE_USER and OFFICE_PASSWORD lines from that file."
  elif [ -t 0 ]; then
    read -r -p "   Owner's user name for the browser [$OWNER]: " reply; OWNER="${reply:-$OWNER}"
    while :; do
      read -r -s -p "   Owner's password (8 characters or more): " PASSWORD; echo
      [ "${#PASSWORD}" -ge 8 ] && break
      note "Too short."
    done
  fi
}

# Write the settings file, mode 600. The token and password go nowhere else.
write_env() {
  local file="$1" data="$2"
  local host="${OFFICE_HOST:-$(env_get "$file" OFFICE_HOST)}" port="${OFFICE_PORT:-$(env_get "$file" OFFICE_PORT)}"
  local tmp; tmp="$(mktemp)"
  {
    echo "# Settings of The Office. Mode 600. Never put this file in the data folder or a backup."
    env_line OFFICE_DATA "$data"
    env_line CLAUDE_CODE_OAUTH_TOKEN "$TOKEN"
    env_line OFFICE_HOST "${host:-127.0.0.1}"
    env_line OFFICE_PORT "${port:-4700}"
    echo "# The owner's login. Used only on the first start, to set the password; you can clear both lines after."
    env_line OFFICE_USER "$OWNER"
    env_line OFFICE_PASSWORD "$PASSWORD"
  } > "$tmp"
  $SUDO mkdir -p "$(dirname "$file")"
  $SUDO install -m 600 "$tmp" "$file"
  rm -f "$tmp"
  PORT="${port:-4700}"; HOST="${host:-127.0.0.1}"
}

build() {
  local dir="$1"
  say "Installing packages and building the browser pages (a few minutes the first time)"
  (cd "$dir" && $SUDO npm ci --no-audit --no-fund >/dev/null 2>&1 && $SUDO npm run build:web >/dev/null 2>&1) || die "the build failed; run 'npm ci && npm run build:web' in $dir to see why"
}

# Make the office in the data folder: from a backup when --restore was given, else a new one, else keep what is there.
#   make_office DATA DIR OWNER [command prefix that runs bin/office as the right user...]
make_office() {
  local data="$1" dir="$2" owner="$3"; shift 3
  if [ -z "$RESTORE" ]; then
    if [ -f "$data/office.json" ]; then note "Using the office already in $data"
    else "$@" "$dir/bin/office" init | sed 's/^/   /'; fi
    return
  fi
  say "Restoring the backup"
  if curl -s -m 3 -o /dev/null --noproxy '*' "http://127.0.0.1:$PORT/api/me" 2>/dev/null; then
    die "a server is still running on port $PORT. Stop it first, then run this again."
  fi
  if [ -n "$(ls -A "$data" 2>/dev/null)" ]; then
    local aside; aside="$data.before-restore-$(date +%Y%m%d-%H%M%S)"
    mv "$data" "$aside"
    note "The data folder that was there is kept as $aside"
  fi
  mkdir -p "$data"
  # A copy the office's own user can read, removed afterwards.
  local copy="$data.restore-file.tar.gz"
  install -m 600 "$RESTORE" "$copy"
  if [ -n "$owner" ]; then chown "$owner:$owner" "$data" "$copy"; fi
  local ok=0
  "$@" "$dir/bin/office" restore "$copy" | sed 's/^/   /' && ok=1
  rm -f "$copy"
  [ "$ok" = 1 ] || die "the restore failed"
}

wait_up() {
  for _ in $(seq 1 40); do
    if curl -s -m 3 -o /dev/null --noproxy '*' "http://127.0.0.1:$PORT/api/me" 2>/dev/null; then return 0; fi
    sleep 0.5
  done
  return 1
}

# ------------------------------------------------------------------ macOS
mac() {
  SUDO=""
  local envfile="${OFFICE_ENV_FILE:-$HOME/.the-office/office.env}"
  local data="${OFFICE_DATA:-$(env_get "$envfile" OFFICE_DATA)}"
  local plist="$HOME/Library/LaunchAgents/com.theoffice.server.plist" label="com.theoffice.server"

  if [ "$UNINSTALL" = 1 ]; then
    launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
    rm -f "$plist"
    say "The login service is removed. Your data in ${data:-$HOME/office-data} and your settings in $envfile are untouched."
    return
  fi

  say "Checking what is needed"
  command -v git >/dev/null || die "git is missing. Install the Xcode command line tools: xcode-select --install"
  if ! node_ok; then
    command -v brew >/dev/null || die "Node.js $NODE_NEED_MAJOR.$NODE_NEED_MINOR or later is needed. Install it from https://nodejs.org or with Homebrew, then run this again."
    note "Installing Node.js with Homebrew"
    brew install node >/dev/null
    node_ok || die "Node.js is still older than $NODE_NEED_MAJOR.$NODE_NEED_MINOR"
  fi
  note "Node.js $(node -v), git $(git --version | awk '{print $3}')"

  build "$HERE"

  say "Settings"
  pick_data "$data" "$HOME/office-data"; data="$DATA"
  local fresh=1; { [ -f "$data/auth.json" ] || [ -n "$RESTORE" ]; } && fresh=0   # a backup brings the owner's password with it
  ask_secrets "$envfile" "$fresh"
  write_env "$envfile" "$data"
  note "Saved to $envfile"
  [ -n "$TOKEN" ] || note "No Claude token: that is fine. Open Michael in the browser, switch to Terminal and run /login once. Only SDK employees need a token; save one in Settings."

  if [ -n "$RESTORE" ] && launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1; then
    launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true; SERVICE=yes; sleep 2
  fi
  make_office "$data" "$HERE" "" env "OFFICE_DATA=$data"

  local running=0
  if curl -s -m 3 -o /dev/null --noproxy '*' "http://127.0.0.1:$PORT/api/me" 2>/dev/null; then running=1; fi
  # A server suspended with Ctrl+Z still holds the port but answers nothing.
  if [ "$running" = 0 ] && lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
    running=1
    note "Something holds port $PORT but does not answer: most likely a server suspended with Ctrl+Z."
    note "Bring it back with 'fg' in its window, then stop it with Ctrl+C."
  fi

  if [ "$SERVICE" = ask ]; then
    SERVICE=no
    if [ -t 0 ]; then
      read -r -p "   Keep The Office running and start it at login? [y/N] " reply
      case "$reply" in y|Y|yes) SERVICE=yes ;; esac
    fi
  fi

  if [ "$SERVICE" = yes ]; then
    say "Login service"
    if [ "$running" = 1 ] && ! launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1; then
      die "a server is already answering on port $PORT. Stop it first (Ctrl+C in its window), then run this again."
    fi
    mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
    cat > "$plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key><array><string>$HERE/bin/office</string><string>serve</string></array>
  <key>WorkingDirectory</key><string>$HERE</string>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>$(dirname "$(command -v node)"):$(dirname "$(command -v git)"):/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>OFFICE_ENV_FILE</key><string>$envfile</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$HOME/Library/Logs/the-office.log</string>
  <key>StandardErrorPath</key><string>$HOME/Library/Logs/the-office.log</string>
</dict></plist>
EOF
    launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
    launchctl bootstrap "gui/$(id -u)" "$plist"
    if wait_up; then note "Running. It starts again at login and after a crash."; else note "It did not answer yet. See ~/Library/Logs/the-office.log"; fi
    say "Done"
    note "Open:     http://127.0.0.1:$PORT"
    note "Restart:  launchctl kickstart -k gui/$(id -u)/$label"
    note "Log:      tail -f ~/Library/Logs/the-office.log"
    note "Commands: $HERE/bin/office tree"
  else
    say "Done"
    if [ "$running" = 1 ]; then note "A server is already running on port $PORT. Restart it to use the new code."; fi
    note "Start:    $HERE/bin/office serve     (leave that window open)"
    note "Open:     http://127.0.0.1:$PORT"
    note "Commands: $HERE/bin/office tree"
  fi
  note "Update later: git pull, then ./install.sh again."
}

# ------------------------------------------------------------------ Ubuntu / Debian
UNIT=/etc/systemd/system/the-office.service

# git, curl, tar and Node.js. $ROOT is "sudo" or nothing.
linux_needs() {
  say "Checking what is needed"
  local missing=""
  for p in git curl tar; do command -v "$p" >/dev/null || missing="$missing $p"; done
  if [ -n "$missing" ] || [ ! -e /etc/ssl/certs/ca-certificates.crt ]; then
    note "Installing:$missing ca-certificates"
    $ROOT apt-get update -qq >/dev/null 2>&1 && $ROOT env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends git curl tar ca-certificates >/dev/null 2>&1 \
      || die "could not install$missing with apt"
  fi
  if ! node_ok; then
    note "Installing Node.js $NODE_NEED_MAJOR from NodeSource"
    curl -fsSL "https://deb.nodesource.com/setup_${NODE_NEED_MAJOR}.x" | $ROOT bash - >/dev/null 2>&1
    $ROOT env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nodejs >/dev/null 2>&1 || true
    hash -r
    node_ok || die "Node.js $NODE_NEED_MAJOR.$NODE_NEED_MINOR or later could not be installed"
  fi
  note "Node.js $(node -v), git $(git --version | awk '{print $3}')"
}

linux() {
  command -v apt-get >/dev/null || die "this script knows Ubuntu and Debian (apt). On another Linux follow docs/install.md."
  ROOT=""
  if [ "$(id -u)" != 0 ]; then command -v sudo >/dev/null && ROOT="sudo" || ROOT="false"; fi
  local systemd=0; [ -d /run/systemd/system ] && systemd=1

  if [ "$UNINSTALL" = 1 ]; then
    [ "$ROOT" = false ] && die "removing the service needs root or sudo"
    if [ "$systemd" = 1 ]; then $ROOT systemctl disable --now the-office 2>/dev/null || true; fi
    $ROOT rm -f "$UNIT"; [ "$systemd" = 1 ] && $ROOT systemctl daemon-reload
    say "The service is removed. Data, settings and code are untouched."
    return
  fi

  # An update keeps the way it was installed; a first install asks, and a home install is the default.
  if [ "$WHERE" = ask ]; then
    if [ -f "$UNIT" ] && grep -q '^User=office$' "$UNIT"; then WHERE=system
    elif [ -f "$UNIT" ] || [ -f "${OFFICE_ENV_FILE:-$HOME/.the-office/office.env}" ]; then WHERE=home
    elif [ -f /etc/the-office/office.env ]; then WHERE=system
    else
      WHERE=home
      if [ -t 0 ]; then
        note "Where should The Office live?"
        note "  1) In your home folder, running as you ($(id -un)). Simple; employees can reach what you can."
        note "  2) In system folders (/opt, /var/lib, /etc), running as its own user. Employees cannot reach your files."
        read -r -p "   Choose [1]: " reply
        [ "$reply" = 2 ] && WHERE=system
      fi
    fi
  fi
  if [ "$WHERE" = system ]; then linux_system "$systemd" "$@"; else linux_home "$systemd"; fi
}

# In the home folder of whoever runs this, from this clone.
linux_home() {
  local systemd="$1" me; me="$(id -un)"
  local envfile="${OFFICE_ENV_FILE:-$HOME/.the-office/office.env}"
  local data="${OFFICE_DATA:-$(env_get "$envfile" OFFICE_DATA)}"
  [ "$ROOT" = false ] && ! { node_ok && command -v git >/dev/null && command -v curl >/dev/null; } && die "Node.js, git or curl is missing and there is no sudo to install it"
  linux_needs
  SUDO=""
  build "$HERE"

  say "Settings"
  pick_data "$data" "$HOME/office-data"; data="$DATA"
  local fresh=1; { [ -f "$data/auth.json" ] || [ -n "$RESTORE" ]; } && fresh=0   # a backup brings the owner's password with it
  ask_secrets "$envfile" "$fresh"
  write_env "$envfile" "$data"
  note "Saved to $envfile"
  [ -n "$TOKEN" ] || note "No Claude token: that is fine. Open Michael in the browser, switch to Terminal and run /login once. Only SDK employees need a token; save one in Settings."
  if [ -n "$RESTORE" ] && [ "$systemd" = 1 ] && [ -f "$UNIT" ] && [ "$ROOT" != false ]; then $ROOT systemctl stop the-office || true; fi
  make_office "$data" "$HERE" "" env "OFFICE_DATA=$data"

  local why=""
  if [ "$SERVICE" = no ]; then why="You chose no service."
  elif [ "$systemd" = 0 ]; then why="This machine has no systemd, so no service was set up."
  elif [ "$ROOT" = false ]; then why="There is no sudo, so no service was set up."
  elif [ "$SERVICE" = ask ] && [ -t 0 ] && [ ! -f "$UNIT" ]; then
    read -r -p "   Keep The Office running and start it when the machine starts? (needs sudo) [Y/n] " reply
    case "$reply" in n|N|no) why="You chose no service." ;; esac
  fi
  if [ -n "$why" ]; then
    say "Done"
    note "$why"
    note "Start:    $HERE/bin/office serve     (leave that window open)"
    note "Open:     http://$HOST:$PORT"
    note "Commands: $HERE/bin/office tree"
    note "Update later: git pull, then ./install.sh again."
    return
  fi

  say "Service (runs as $me)"
  local tmp; tmp="$(mktemp)"
  cat > "$tmp" <<EOF
# The Office, installed in $me's home by install.sh.
[Unit]
Description=The Office: a lasting team of AI agents
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$me
WorkingDirectory=$HERE
Environment="OFFICE_ENV_FILE=$envfile"
Environment="PATH=$(dirname "$(command -v node)"):/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
ExecStart="$HERE/bin/office" serve
Restart=always
RestartSec=5
KillMode=control-group
TimeoutStopSec=30
# Employees cannot become root through sudo, even when this user may.
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
EOF
  $ROOT install -m 644 "$tmp" "$UNIT"; rm -f "$tmp"
  $ROOT systemctl daemon-reload
  $ROOT systemctl enable the-office >/dev/null 2>&1
  $ROOT systemctl restart the-office
  if wait_up; then note "Running, and it starts with the machine."; else note "It did not answer yet. See: journalctl -u the-office -n 50"; fi
  say "Done"
  note "Open:     http://$HOST:$PORT   (from this machine; set OFFICE_HOST in $envfile to reach it from others)"
  note "Restart:  sudo systemctl restart the-office"
  note "Log:      journalctl -u the-office -f"
  note "Commands: $HERE/bin/office tree"
  note "Update later: git pull, then ./install.sh again."
}

# In system folders, run by the user "office".
linux_system() {
  local systemd="$1"; shift
  if [ "$(id -u)" != 0 ]; then
    [ "$ROOT" = sudo ] || die "a system install needs root or sudo"
    exec sudo --preserve-env=CLAUDE_CODE_OAUTH_TOKEN,OFFICE_USER,OFFICE_PASSWORD,OFFICE_PORT,OFFICE_HOST,OFFICE_DATA bash "$0" --system "$@" ${RESTORE:+--restore "$RESTORE"}
  fi
  SUDO=""; ROOT=""
  local dir=/opt/the-office data="${OFFICE_DATA:-/var/lib/the-office}" envfile=/etc/the-office/office.env unit="$UNIT"
  linux_needs

  if [ "$HERE" != "$dir" ]; then
    say "Copying the code to $dir"
    mkdir -p "$dir"
    # The committed files only: no node_modules, no data, nothing local.
    git -c safe.directory='*' -C "$HERE" archive HEAD | tar -x -C "$dir"
    git -c safe.directory='*' -C "$HERE" rev-parse HEAD > "$dir/VERSION"
  fi
  build "$dir"

  say "Settings"
  note "Data folder: $data"
  id office >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/the-office --shell /usr/sbin/nologin office
  mkdir -p "$data" && chown -R office:office "$data"
  local fresh=1; { [ -f "$data/auth.json" ] || [ -n "$RESTORE" ]; } && fresh=0   # a backup brings the owner's password with it
  ask_secrets "$envfile" "$fresh"
  write_env "$envfile" "$data"
  note "Saved to $envfile (readable by root only)"
  [ -n "$TOKEN" ] || note "No Claude token: that is fine. Open Michael in the browser, switch to Terminal and run /login once. Only SDK employees need a token; save one in Settings."

  local as_office=(runuser -u office -- env "OFFICE_DATA=$data" "HOME=/var/lib/the-office")
  if [ -n "$RESTORE" ] && [ "$systemd" = 1 ] && [ -f "$UNIT" ]; then systemctl stop the-office || true; fi
  make_office "$data" "$dir" office "${as_office[@]}"

  if [ "$SERVICE" = no ] || [ "$systemd" = 0 ]; then
    say "Done"
    [ "$systemd" = 0 ] && note "This machine has no systemd, so no service was set up."
    note "Start: set -a; . $envfile; set +a; runuser -u office -- $dir/bin/office serve"
    return
  fi

  say "Service"
  install -m 644 "$dir/deploy/the-office.service" "$unit"
  systemctl daemon-reload
  systemctl enable the-office >/dev/null 2>&1
  systemctl restart the-office
  if wait_up; then note "Running, and it starts with the machine."; else note "It did not answer yet. See: journalctl -u the-office -n 50"; fi
  say "Done"
  note "Open:     http://$HOST:$PORT   (from this machine; set OFFICE_HOST in $envfile to reach it from others)"
  note "Restart:  sudo systemctl restart the-office"
  note "Log:      journalctl -u the-office -f"
  note "Commands: sudo -u office env OFFICE_DATA=$data $dir/bin/office tree"
  note "Update later: git pull in your clone, then ./install.sh again."
}

case "$(uname -s)" in
  Darwin) mac ;;
  Linux) linux "$@" ;;
  *) die "this script knows macOS and Ubuntu/Debian only" ;;
esac
