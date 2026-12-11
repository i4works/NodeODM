#!/bin/bash
# Runs scripts/clients.js remove inside the engine container, e.g.:
#   docker exec -it <container> remove-client.sh
set -e
DIR="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
# Load node via nvm quietly (/usr/bin/node -> node.sh prints "Now using node")
if [ -n "$NVM_DIR" ] && [ -s "$NVM_DIR/nvm.sh" ]; then
    . "$NVM_DIR/nvm.sh" >/dev/null
    nvm use --silent "${NODE_VERSION:-14}" >/dev/null
fi
cd "$DIR/.."
exec node "$DIR/clients.js" remove "$@"
