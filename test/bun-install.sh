#!/usr/bin/env bash
# Run after build:dist and scripts/test-binary-module.js. Pack the local
# binaries so the default loader is tested even before the npm release.
set -euo pipefail

project=$(mktemp -d)
trap 'rm -rf "$project"' EXIT
platform=$(node scripts/current.js tdlibPackageName)
pack() {
  npm pack --ignore-scripts --silent --pack-destination "$project" "$1"
}
wrapper=$(pack .)
dispatcher=$(pack ./packages/tdjson)
binary=$(pack "./packages/$platform")

version=$(node -p 'require("./packages/tdjson/package.json").tdlib.version')
commit=$(node -p 'require("./packages/tdjson/package.json").tdlib.commit')
cp test/fixtures/bun-client.mjs "$project/client.mjs"
unset TDLIB_PATH
cd "$project"
cat > package.json <<JSON
{
  "private": true,
  "overrides": {
    "@tdlib-native/tdjson": "file:./$dispatcher",
    "@tdlib-native/$platform": "file:./$binary"
  }
}
JSON
bun add --trust "./$wrapper"
bun client.mjs "$version" "$commit"
bun build --compile --aot client.mjs --outfile client

# Only the executable should be needed at runtime. Remove access to the
# original paths as well as running from a different working directory.
mv node_modules dependencies
mkdir standalone
mv client standalone/
cd standalone
TMPDIR="$PWD" ./client "$version" "$commit"
