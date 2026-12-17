#!/bin/bash
# start the trial server; writes serve.pid; the port is in serve.out
source /trial/env.sh
cd /trial/work
echo $$ > /trial/serve.pid
OPENCODE_SERVER_PASSWORD=$(cat /trial/pw) exec opencode serve --hostname 127.0.0.1 --port ${PORT:-0} > /trial/serve.out 2> /trial/serve.err
