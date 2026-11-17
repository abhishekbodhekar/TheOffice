#!/bin/sh
# Runs the tests and the live step 1 check inside a Linux container.
# Needs Docker running and CLAUDE_CODE_OAUTH_TOKEN in the environment (passed through, never printed).
set -eu
REPO="$(cd "$(dirname "$0")/.." && pwd)"
: "${CLAUDE_CODE_OAUTH_TOKEN:?set CLAUDE_CODE_OAUTH_TOKEN first}"
docker run --rm -e CLAUDE_CODE_OAUTH_TOKEN -e ONLY -v "$REPO":/src:ro node:22-bookworm-slim sh -c '
  set -eu
  apt-get update -qq >/dev/null && apt-get install -y -qq git >/dev/null 2>&1
  mkdir /work && cd /src && tar --exclude=node_modules --exclude=.git --exclude=poc -cf - . | tar -xf - -C /work
  cd /work && npm ci --no-audit --no-fund >/dev/null
  node --version && uname -sm
  npm test 2>&1 | tail -8
  if [ "${ONLY:-}" = terminal ]; then node scripts/live-terminal.ts /tmp/office-linux-term; exit $?; fi
  node scripts/live-step1.ts /tmp/office-linux
  node scripts/live-step2.ts /tmp/office-linux2
  node scripts/live-step3.ts /tmp/office-linux3
  node scripts/live-step4.ts /tmp/office-linux4
  node scripts/live-step5.ts /tmp/office-linux5
  node scripts/live-step7.ts /tmp/office-linux7
  node scripts/live-terminal.ts /tmp/office-linux-term
'
