#!/usr/bin/env bash
set -euo pipefail
shopt -s nullglob

install() {
  if [[ -f "$1/package-lock.json" ]]; then
    npm --prefix "$1" ci --include=dev
  elif [[ -f "$1/package.json" ]]; then
    npm --prefix "$1" install --include=dev
  fi
}

workspaces=''
install .
if [[ -f package.json ]]; then
  if node -e 'process.exit(require("./package.json").workspaces ? 0 : 1)'; then
    workspaces=$(npm query .workspace | node -e '
      const entries = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
      for (const { location } of entries) console.log(location);
    ')
  fi
  npm run build --if-present
fi

for directory in plugins/*; do
  if [[ ! -f "$directory/package.json" && ! -f "$directory/package-lock.json" ]]; then
    continue
  fi
  if [[ $'\n'"$workspaces"$'\n' == *$'\n'"$directory"$'\n'* ]]; then
    npm run build --if-present --workspace "$directory"
  else
    install "$directory"
    npm --prefix "$directory" run build --if-present
  fi
done
