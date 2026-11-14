#!/bin/sh
set -eu
exec "$npm_node_execpath" scripts/embed-sql.ts
