#!/bin/sh
# Prepares the data volume, marks a new instance as sealed, then runs the given command.
set -eu

mkdir -p "$HOME" "$T3CODE_HOME/userdata" /data/projects

# A new volume starts sealed: this container holds nothing but its own projects (D12, D23).
# Settings changed later in the app are kept; this only writes the first file.
settings="$T3CODE_HOME/userdata/settings.json"
if [ ! -e "$settings" ]; then
  printf '{\n  "factorySealedInstance": true\n}\n' >"$settings"
fi

exec "$@"
