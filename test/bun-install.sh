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
bun -e '
  import assert from "node:assert/strict";
  import { Client } from "tdlib-native";
  import { TDLibAddon } from "tdlib-native/addon";

  const { version, commit } = require("@tdlib-native/tdjson");
  const adapter = await TDLibAddon.create();
  Client.disableLogs(adapter);
  const client = new Client(adapter);
  try {
    await client.start();
    assert.equal(client.syncApi.getOption({ name: "version" }).value, version);
    assert.equal((await client.api.getOption({ name: "commit_hash" })).value, commit);
  } finally {
    await client.destroy();
  }
'
