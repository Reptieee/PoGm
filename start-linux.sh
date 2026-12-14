#!/bin/sh
cd "$(dirname "$0")" || exit 1
case "$(uname -m)" in arm64|aarch64) arch=arm64 ;; *) arch=x64 ;; esac
node="runtime/$(uname -s | tr '[:upper:]' '[:lower:]')-$arch/node"
[ -x "$node" ] || node=node
exec "$node" app/server/server.js "$@"
