import assert from "node:assert/strict";
import { Client } from "tdlib-native";
import { TDLibAddon } from "tdlib-native/addon";

const [version, commit] = process.argv.slice(2);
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
