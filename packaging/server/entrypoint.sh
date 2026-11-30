#!/bin/sh
# Prepares the data volume, marks a new instance as sealed, then runs the given command.
set -eu

mkdir -p "$HOME" "$T3CODE_HOME/userdata" /data/projects

# A new volume starts sealed: this container holds nothing but its own projects (D12, D23).
# Only a volume with no database and no settings yet counts as new, so a setting turned off
# later, or a settings file removed from an existing instance, is never turned back on.
userdata="$T3CODE_HOME/userdata"
if [ ! -e "$userdata/settings.json" ] && [ ! -e "$userdata/statev2.sqlite" ]; then
  printf '{\n  "factorySealedInstance": true\n}\n' >"$userdata/settings.json"
fi

exec "$@"
