#!/usr/bin/env bash
# Run a command on the hosted-demo VM (key and host stay outside the repo: keys/ and .data/vm-host).
exec ssh -i "$(dirname "$0")/../keys/gcp_proba_ed25519" -o ConnectTimeout=20 -o ServerAliveInterval=30 "proba@$(cat "$(dirname "$0")/../.data/vm-host")" "$@"
