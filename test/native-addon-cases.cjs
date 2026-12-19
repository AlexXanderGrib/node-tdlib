const assert = require("node:assert/strict");
const path = require("node:path");
const { Worker } = require("node:worker_threads");
const { setTimeout: delay } = require("node:timers/promises");
const root = path.resolve(__dirname, "..");
const defaultAddonPath = path.join(root, "build/Release/td.node");
const addonPath = process.env.TDLIB_NATIVE_ADDON_PATH || defaultAddonPath;
const directory = path.join(root, "build/test-fixtures");
const extension = process.platform === "darwin" ? ".dylib" : ".so";
const library = path.join(directory, `tdjson${extension}`);
const incomplete = path.join(directory, `incomplete${extension}`);
const modernOnly = path.join(directory, `modern-only${extension}`);
const publicPackage = path.join(directory, "public-package");
let addon;

const cases = {
  "failed symbol loads leave no dangling functions and can be retried": async () => {
    assert.equal("load_tdjson_static" in addon, false);
    assert.equal(addon.get_loading_mode(), "dynamic");
    assert.throws(() => addon.load_tdjson(""), /nonempty library path/);
    assert.throws(() => addon.load_tdjson(library + "\0ignored"), /NUL/);
    assert.throws(() => addon.load_tdjson(incomplete), /td_create_client_id/);
    assert.equal(addon.is_td_loaded(), false);
    assert.throws(() => addon.td_json_client_create(0), /not loaded/);
    assert.equal(addon.load_tdjson(library), true);
    assert.equal(addon.load_tdjson(library), true);
    assert.throws(() => addon.load_tdjson(incomplete), /already loaded/);
    assert.equal(addon.td_execute("{}"), "{}");
    addon.unload_tdjson();
    assert.equal(addon.is_td_loaded(), false);
    addon.load_tdjson(library);
    addon.unload_tdjson();
  },

  "validates values before narrowing and retries failed modern initialization":
    async () => {
      addon.load_tdjson(library);
      for (const timeout of [NaN, Infinity, -1, 301]) {
        assert.throws(() => addon.td_json_client_create(timeout), /timeout/);
        assert.throws(() => addon.tdn_init(timeout), /timeout/);
      }
      for (const id of [NaN, Infinity, 1.5, 0, -1, 2 ** 32 + 1]) {
        assert.throws(() => addon.td_send(id, "{}"), /client ID/);
      }
      for (const level of [NaN, Infinity, -1, 1.5, 2 ** 32]) {
        assert.throws(
          () => addon.td_set_log_message_callback(level, null),
          /verbosity/
        );
      }
      assert.throws(() => addon.td_execute("{}\0ignored"), /NUL/);
      assert.equal(JSON.parse(addon.td_execute("stats")).clients, 0);
      addon.tdn_init(0);
      assert.throws(() => addon.tdn_init(0), /already initialized/);
      assert.equal(await addon.td_receive(), null);
      addon.tdn_unref();
    },

  "preserves sync and async responses larger than 1 MiB": async () => {
    addon.load_tdjson(library);
    const expected = addon.td_execute("large");
    assert.equal(JSON.parse(expected).value.length, 2 * 1024 * 1024);
    assert.equal(addon.td_json_client_execute(null, "large"), expected);
    assert.equal(addon.td_execute("null"), null);
    const client = addon.td_json_client_create(0);
    addon.td_json_client_send(client, expected);
    assert.equal(await addon.td_json_client_receive(client), expected);
    assert.equal(await addon.td_json_client_receive(client), null);
    addon.td_json_client_destroy(client);
    addon.unload_tdjson();
  },

  "rejects duplicate receives and cancels long waits before client destruction":
    async () => {
      addon.load_tdjson(library);
      const client = addon.td_json_client_create(300);
      const receiving = addon.td_json_client_receive(client);
      const rejected = assert.rejects(receiving, /destroyed/);
      await assert.rejects(addon.td_json_client_receive(client), /not finished/);
      await delay(20);
      assert.throws(() => addon.unload_tdjson(), /active/);
      const start = Date.now();
      addon.td_json_client_destroy(client);
      assert.ok(Date.now() - start < 1000);
      await rejected;
      await assert.rejects(addon.td_json_client_receive(client), /destroyed/);
      assert.throws(() => addon.td_json_client_send(client, "{}"), /destroyed/);
      assert.throws(() => addon.td_json_client_execute(client, "{}"), /destroyed/);
      addon.td_json_client_destroy(client);
      assert.equal(JSON.parse(addon.td_execute("stats")).clients, 0);
      addon.unload_tdjson();
    },

  "honors the full receive timeout across short polling intervals": async () => {
    addon.load_tdjson(library);
    const client = addon.td_json_client_create(0.25);
    const start = Date.now();
    assert.equal(await addon.td_json_client_receive(client), null);
    assert.ok(Date.now() - start >= 230);
    addon.td_json_client_destroy(client);
    addon.unload_tdjson();
  },

  "queued callbacks remain safe when a client external is garbage-collected":
    async () => {
      addon.load_tdjson(library);
      let client = addon.td_json_client_create(0);
      addon.td_json_client_send(client, "{}");
      const received = addon.td_json_client_receive(client).catch((error) => error);
      client = null;
      for (let i = 0; i < 30; i++) {
        global.gc();
        await delay(5);
        if (JSON.parse(addon.td_execute("stats")).clients === 0) break;
      }
      await received;
      assert.equal(JSON.parse(addon.td_execute("stats")).clients, 0);
      addon.unload_tdjson();
    },

  "bounds log floods, frees failed enqueues, and supports callback replacement":
    async () => {
      addon.load_tdjson(library);
      const messages = [];
      addon.td_set_log_message_callback(1024, (level, text) =>
        messages.push([level, text])
      );
      assert.throws(() => addon.unload_tdjson(), /active/);
      addon.td_execute("flood");
      await delay(50);
      assert.ok(messages.length > 0 && messages.length <= 256);
      assert.ok(messages.every(([, text]) => text.length <= 16 * 1024));
      for (let i = 0; i < 50; i++) {
        addon.td_set_log_message_callback(3, () => {});
      }
      addon.td_set_log_message_callback(0, null);
      addon.unload_tdjson();
    },

  "legacy clients clean up when a Node worker is terminated during receive":
    async () => {
      addon.load_tdjson(library);
      for (let i = 0; i < 5; i++) {
        const worker = new Worker(
          path.join(__dirname, "fixtures/legacy-pending.cjs"),
          { workerData: { addonPath, library } }
        );
        await new Promise((resolve, reject) => {
          worker.once("message", resolve);
          worker.once("error", reject);
        });
        await worker.terminate();
        assert.equal(JSON.parse(addon.td_execute("stats")).clients, 0);
      }
      addon.unload_tdjson();
    },

  "concurrent worker clients keep responses separate and survive a sibling termination":
    async () => {
      addon.load_tdjson(library);
      const workers = [];
      const message = (worker) =>
        new Promise((resolve, reject) => {
          worker.once("message", resolve);
          worker.once("error", reject);
        });
      try {
        const ready = [];
        for (let id = 0; id < 3; id++) {
          const worker = new Worker(
            path.join(__dirname, "fixtures/legacy-echo.cjs"),
            { workerData: { addonPath, library } }
          );
          workers.push(worker);
          ready.push(message(worker));
        }
        assert.deepEqual(await Promise.all(ready), ["ready", "ready", "ready"]);
        assert.equal(JSON.parse(addon.td_execute("stats")).clients, 3);
        assert.throws(() => addon.unload_tdjson(), /active/);
        const requests = workers.map((_, id) => JSON.stringify({ id, round: 1 }));
        const replies = workers.map(message);
        workers.forEach((worker, id) => worker.postMessage(requests[id]));
        assert.deepEqual(await Promise.all(replies), requests);
        // All three clients now have a receive pending. Stop just one environment.
        await workers[0].terminate();
        assert.equal(JSON.parse(addon.td_execute("stats")).clients, 2);
        const remaining = workers.slice(1);
        const next = remaining.map((_, id) =>
          JSON.stringify({ id: id + 1, round: 2 })
        );
        const responses = remaining.map(message);
        remaining.forEach((worker, id) => worker.postMessage(next[id]));
        assert.deepEqual(await Promise.all(responses), next);
        const exits = remaining.map(
          (worker) => new Promise((resolve) => worker.once("exit", resolve))
        );
        remaining.forEach((worker) => worker.postMessage("close"));
        assert.deepEqual(await Promise.all(exits), [0, 0]);
        assert.equal(JSON.parse(addon.td_execute("stats")).clients, 0);
        addon.unload_tdjson();
      } finally {
        await Promise.all(workers.map((worker) => worker.terminate()));
      }
    },

  "modern receivers belong to one environment and can be recreated after teardown":
    async () => {
      addon.load_tdjson(library);
      for (let i = 0; i < 5; i++) {
        const worker = new Worker(
          path.join(__dirname, "fixtures/modern-pending.cjs"),
          { workerData: { addonPath, library } }
        );
        await new Promise((resolve, reject) => {
          worker.once("message", resolve);
          worker.once("error", reject);
        });
        assert.throws(() => addon.tdn_init(0), /already initialized/);
        assert.throws(() => addon.td_receive(), /uninitialized/);
        await worker.terminate();
      }
      addon.unload_tdjson();
    },

  "unreferenced modern workers allow natural process shutdown": async () => {
    addon.load_tdjson(library);
    addon.tdn_init(300);
    addon.td_receive();
    addon.tdn_unref();
  },

  "reports user log callback exceptions without throwing across the C callback":
    async () => {
      addon.load_tdjson(library);
      const error = new Promise((resolve) =>
        process.once("uncaughtException", resolve)
      );
      addon.td_set_log_message_callback(3, () => {
        throw new Error("log callback failed");
      });
      const [caught] = await Promise.all([error, delay(30)]);
      assert.match(caught.message, /log callback failed/);
      addon.td_set_log_message_callback(0, null);
      addon.unload_tdjson();
    },

  "CommonJS and ESM public adapters resolve the default binary dispatcher":
    async () => {
      const { pathToFileURL } = require("node:url");
      const commonjs = require(path.join(publicPackage, "dist/addon.js"));
      const esm = await import(
        pathToFileURL(path.join(publicPackage, "dist/addon.mjs")).href
      );
      for (const { TDLibAddon } of [commonjs, esm]) {
        const adapter = await TDLibAddon.create(undefined, addonPath);
        assert.equal(adapter.execute(null, "{}"), "{}");
        const client = adapter.create(1);
        adapter.send(client, '{"default":"works"}');
        assert.equal(JSON.parse(await adapter.receive(client)).default, "works");
        await adapter.destroy(client);
        assert.throws(() => addon.unload_tdjson(), /modern client IDs/);
      }
    },

  "the public adapter receives concurrently and destroys clients promptly":
    async () => {
      const { TDLibAddon } = require(path.join(root, "dist/addon.js"));
      const adapter = await TDLibAddon.create(
        library,
        addonPath === defaultAddonPath ? undefined : addonPath
      );
      const waiting = adapter.create(300);
      const ready = adapter.create(1);
      const pending = adapter.receive(waiting);
      const rejected = assert.rejects(pending, /destroyed/);
      adapter.send(ready, "{}");
      const start = Date.now();
      assert.ok(JSON.parse(await adapter.receive(ready))["@client_id"] > 0);
      await adapter.destroy(waiting);
      assert.ok(Date.now() - start < 1000);
      await rejected;
      await assert.rejects(adapter.destroy(waiting), /already destroyed/);
      await assert.rejects(adapter.receive(waiting), /destroyed/);
      assert.throws(() => adapter.send(waiting, "{}"), /destroyed/);
      assert.throws(() => adapter.execute(waiting, "{}"), /destroyed/);
      const message = new Promise((resolve) =>
        adapter.setLogMessageCallback(3, resolve)
      );
      assert.equal(await message, "registered");
      adapter.setLogMessageCallback(0, null);
      await adapter.destroy(ready);
      assert.throws(() => addon.unload_tdjson(), /modern client IDs/);
    },

  "modern receives preserve large responses and prevent unloading managed clients":
    async () => {
      addon.load_tdjson(library);
      addon.tdn_init(0);
      const id = addon.td_create_client_id();
      const expected = addon.td_execute("large");
      addon.td_send(id, expected);
      const actual = JSON.parse(await addon.td_receive());
      assert.equal(actual.value, JSON.parse(expected).value);
      assert.equal(actual["@client_id"], id);
      assert.equal(await addon.td_receive(), null);
      assert.throws(() => addon.unload_tdjson(), /modern client IDs/);
      addon.tdn_unref();
    },

  "the public adapter loads a modern-only TDLib and rejects raw receiver competition":
    async () => {
      const { TDLibAddon } = require(path.join(root, "dist/addon.js"));
      const adapter = await TDLibAddon.create(modernOnly, addonPath);
      assert.throws(() => addon.td_json_client_create(1), /legacy JSON API/);
      assert.throws(
        () => addon.td_json_client_execute(null, "{}"),
        /legacy JSON API/
      );
      const a = adapter.create(1),
        b = adapter.create(1);
      assert.throws(() => addon.tdn_init(1), /dispatcher owns/);
      assert.throws(() => addon.td_send(1, "{}"), /managed client API/);
      adapter.send(a, '{"bot":"a"}');
      adapter.send(b, '{"bot":"b"}');
      const replies = await Promise.all([adapter.receive(a), adapter.receive(b)]);
      assert.deepEqual(
        replies.map((raw) => JSON.parse(raw).bot),
        ["a", "b"]
      );
      assert.notEqual(
        JSON.parse(replies[0])["@client_id"],
        JSON.parse(replies[1])["@client_id"]
      );
      await Promise.all([adapter.destroy(a), adapter.destroy(b)]);
      assert.equal(JSON.parse(addon.td_execute("stats")).managedClients, 0);
    },

  "managed clients validate limits, honor independent timeouts, and reject foreign externals":
    async () => {
      addon.load_tdjson(library);
      for (const timeout of [NaN, Infinity, -1, 301])
        assert.throws(() => addon.td_client_create(timeout), /timeout/);
      for (const limit of [NaN, Infinity, -1, 0, 1.5, 2 ** 32])
        assert.throws(() => addon.td_client_create(1, limit), /queue limit/);
      const legacy = addon.td_json_client_create(0);
      const client = addon.td_client_create(0.2);
      assert.throws(() => addon.td_client_receive(legacy), /Unknown client/);
      assert.throws(() => addon.td_client_send(client, "{}\0ignored"), /NUL/);
      const start = Date.now();
      const pending = addon.td_client_receive(client);
      await assert.rejects(addon.td_client_receive(client), /not finished/);
      assert.equal(await pending, null);
      assert.ok(Date.now() - start >= 150);
      assert.ok(Date.now() - start < 1000);
      await addon.td_client_destroy(client);
      addon.td_json_client_destroy(legacy);
    },

  "routing skips nested client IDs and closure types, preserves order, and never truncates JSON":
    async () => {
      addon.load_tdjson(library);
      const a = addon.td_client_create(1),
        b = addon.td_client_create(1);
      const fake = {
        "@client_id": 2147483647,
        "@type": "updateAuthorizationState",
        authorization_state: { "@type": "authorizationStateClosed" }
      };
      for (let i = 0; i < 20; i++) {
        addon.td_client_send(
          a,
          JSON.stringify({
            bot: "a",
            sequence: i,
            "@extra": [fake, 'escaped \" quote and { } [ ]', { nested: fake }]
          })
        );
        addon.td_client_send(
          b,
          JSON.stringify({ bot: "b", sequence: i, "@extra": fake })
        );
      }
      for (let i = 0; i < 20; i++) {
        const [ra, rb] = await Promise.all([
          addon.td_client_receive(a),
          addon.td_client_receive(b)
        ]);
        assert.equal(JSON.parse(ra).sequence, i);
        assert.equal(JSON.parse(ra).bot, "a");
        assert.equal(JSON.parse(rb).sequence, i);
        assert.equal(JSON.parse(rb).bot, "b");
      }
      const huge = addon.td_execute("large");
      const pending = addon.td_client_receive(a);
      addon.td_client_send(a, huge);
      assert.equal(JSON.parse(await pending).value, JSON.parse(huge).value);
      await Promise.all([addon.td_client_destroy(a), addon.td_client_destroy(b)]);
      assert.equal(JSON.parse(addon.td_execute("stats")).modernReceivePeak, 1);
    },

  "destroy rejects receives immediately but waits for the final closed update":
    async () => {
      addon.load_tdjson(library);
      const client = addon.td_client_create(300);
      addon.td_client_send(client, '{"@type":"fixtureDelayClose"}');
      await addon.td_client_receive(client);
      const pending = addon.td_client_receive(client);
      const rejected = assert.rejects(pending, /destroyed/);
      let closed = false;
      const closing = addon.td_client_destroy(client).then(() => {
        closed = true;
      });
      await rejected;
      await delay(40);
      assert.equal(closed, false, "an ok response must not complete destruction");
      assert.throws(() => addon.td_client_send(client, "{}"), /destroyed/);
      await assert.rejects(addon.td_client_receive(client), /destroyed/);
      addon.td_execute("releaseClose");
      await closing;
      await addon.td_client_destroy(client);
      assert.equal(JSON.parse(addon.td_execute("stats")).managedClients, 0);
    },

  "message and byte limits close a slow consumer while sibling clients keep working":
    async () => {
      addon.load_tdjson(library);
      const slow = addon.td_client_create(1, 4, 16384);
      const bytes = addon.td_client_create(1, 100, 32);
      const healthy = addon.td_client_create(1);
      addon.td_client_send(slow, '{"@type":"fixtureFlood"}');
      addon.td_client_send(bytes, JSON.stringify({ value: "x".repeat(100) }));
      await delay(50);
      await assert.rejects(addon.td_client_receive(slow), /queue overflow/);
      await assert.rejects(addon.td_client_receive(bytes), /queue overflow/);
      const pending = addon.td_client_receive(healthy);
      addon.td_client_send(healthy, '{"healthy":true}');
      assert.equal(JSON.parse(await pending).healthy, true);
      await Promise.all([
        addon.td_client_destroy(slow),
        addon.td_client_destroy(bytes),
        addon.td_client_destroy(healthy)
      ]);
      assert.equal(JSON.parse(addon.td_execute("stats")).managedClients, 0);
    },

  "garbage collection closes a managed client with an outstanding receive":
    async () => {
      addon.load_tdjson(library);
      let client = addon.td_client_create(300);
      const pending = addon.td_client_receive(client).catch((error) => error);
      client = null;
      for (let i = 0; i < 30; i++) {
        global.gc();
        await delay(20);
        if (JSON.parse(addon.td_execute("stats")).managedClients === 0) break;
      }
      assert.equal(JSON.parse(addon.td_execute("stats")).managedClients, 0);
      assert.match((await pending).message, /destroyed/);
    },

  "a terminal receive failure rejects high-level API requests instead of leaving them pending":
    async () => {
      const { TDLibAddon } = require(path.join(root, "dist/addon.js"));
      const { Client } = require(path.join(root, "dist/index.js"));
      const adapter = await TDLibAddon.create(library, addonPath, {
        maxQueuedResponses: 4
      });
      const client = new Client(adapter);
      await client.start();
      await assert.rejects(
        client.api.getOption({ name: "fixtureFlood" }),
        /queue overflow/
      );
      await Promise.all([client.destroy(), client.destroy()]);
      assert.equal(JSON.parse(addon.td_execute("stats")).managedClients, 0);
    },

  "managed clients send in parallel and survive sibling termination and receiver recreation":
    async () => {
      addon.load_tdjson(library);
      for (let round = 0; round < 3; round++) {
        const workers = [];
        const message = (worker) =>
          new Promise((resolve, reject) => {
            worker.once("message", resolve);
            worker.once("error", reject);
          });
        try {
          const ready = [];
          for (let id = 0; id < 3; id++) {
            const worker = new Worker(
              path.join(__dirname, "fixtures/managed-echo.cjs"),
              { workerData: { addonPath, library } }
            );
            workers.push(worker);
            ready.push(message(worker));
          }
          await Promise.all(ready);
          assert.equal(JSON.parse(addon.td_execute("stats")).managedClients, 3);
          const first = workers.map(message);
          workers.forEach((worker, bot) => {
            const type = round === 0 && bot < 2 ? "fixtureConcurrentSend" : "echo";
            worker.postMessage(JSON.stringify({ "@type": type, bot, round }));
          });
          assert.deepEqual(
            await Promise.all(first),
            workers.map((_, bot) => ({ bot, round }))
          );
          await workers[0].terminate();
          assert.equal(JSON.parse(addon.td_execute("stats")).managedClients, 2);
          const remaining = workers.slice(1);
          const second = remaining.map(message);
          remaining.forEach((worker, index) =>
            worker.postMessage(JSON.stringify({ bot: index + 1, round: round + 1 }))
          );
          assert.deepEqual(await Promise.all(second), [
            { bot: 1, round: round + 1 },
            { bot: 2, round: round + 1 }
          ]);
          const exits = remaining.map(
            (worker) => new Promise((resolve) => worker.once("exit", resolve))
          );
          remaining.forEach((worker) => worker.postMessage("close"));
          assert.deepEqual(await Promise.all(exits), [0, 0]);
          assert.equal(JSON.parse(addon.td_execute("stats")).managedClients, 0);
          assert.equal(JSON.parse(addon.td_execute("stats")).modernReceivePeak, 1);
        } finally {
          await Promise.all(workers.map((worker) => worker.terminate()));
        }
      }
    },

  "throwing native calls during worker termination never abort the process":
    async () => {
      // napi_throw fails while a worker stops; node-addon-api must swallow that
      // instead of rethrowing from its catch handler into std::terminate().
      const source = `
        const addon = require(${JSON.stringify(addonPath)});
        require("node:worker_threads").parentPort.postMessage("running");
        for (;;) {
          try { addon.td_send("not a client id", "{}"); } catch {}
        }`;
      for (let i = 0; i < 20; i++) {
        const worker = new Worker(source, { eval: true });
        await new Promise((resolve, reject) => {
          worker.once("message", resolve);
          worker.once("error", reject);
        });
        await delay(2 + (i % 8));
        await worker.terminate();
      }
    },

  "an oversized response claimed by a waiting receive is not counted as backlog":
    async () => {
      addon.load_tdjson(library);
      const client = addon.td_client_create(1, 256, 1024);
      const first = addon.td_client_receive(client);
      // Allowed past the byte limit because a consumer is already waiting.
      addon.td_client_send(client, JSON.stringify({ big: "x".repeat(4096) }));
      // Arrives before JS takes the first response; it must not overflow.
      addon.td_client_send(client, '{"small":true}');
      assert.equal(JSON.parse(await first).big.length, 4096);
      assert.equal(JSON.parse(await addon.td_client_receive(client)).small, true);
      await addon.td_client_destroy(client);
      assert.equal(JSON.parse(addon.td_execute("stats")).managedClients, 0);
    },

  "a worker waiting for client closure does not block client creation elsewhere":
    async () => {
      addon.load_tdjson(library);
      const source = `
        const { parentPort, workerData } = require("node:worker_threads");
        const addon = require(workerData.addonPath);
        addon.load_tdjson(workerData.library);
        parentPort.on("message", (command) => {
          globalThis.client = addon.td_client_create(1);
          if (command === "delayClose")
            addon.td_client_send(globalThis.client, '{"@type":"fixtureDelayClose"}');
          parentPort.postMessage(command);
        });`;
      const spawn = () =>
        new Worker(source, { eval: true, workerData: { addonPath, library } });
      const message = (worker) =>
        new Promise((resolve, reject) => {
          worker.once("message", resolve);
          worker.once("error", reject);
        });
      const closing = spawn();
      const creating = spawn();
      try {
        closing.postMessage("delayClose");
        await message(closing);
        // Its cleanup hook now waits until TDLib reports the delayed closure.
        const terminated = closing.terminate();
        await delay(100);
        creating.postMessage("create");
        assert.equal(await message(creating), "create");
        // Native calls from other environments must not stall meanwhile.
        addon.td_execute("releaseClose");
        await terminated;
        assert.equal(JSON.parse(addon.td_execute("stats")).managedClients, 1);
      } finally {
        await Promise.all([closing.terminate(), creating.terminate()]);
      }
      assert.equal(JSON.parse(addon.td_execute("stats")).managedClients, 0);
    },

  "expired receives leave late responses queued until the next receive":
    async () => {
      addon.load_tdjson(library);
      for (const timeout of [0, 0.01]) {
        const client = addon.td_client_create(timeout);
        const pending = addon.td_client_receive(client);
        // Keep JS busy past the deadline and until the receiver has routed
        // the late response. A queued JS callback must still deliver null.
        const pause = new Int32Array(new SharedArrayBuffer(4));
        Atomics.wait(pause, 0, 0, 30);
        const receives = () => JSON.parse(addon.td_execute("stats")).receives;
        const before = receives();
        addon.td_client_send(client, '{"late":true}');
        const deadline = Date.now() + 1000;
        while (receives() === before && Date.now() < deadline)
          Atomics.wait(pause, 0, 0, 1);
        assert.ok(receives() > before);
        assert.equal(await pending, null);
        assert.equal(JSON.parse(await addon.td_client_receive(client)).late, true);
        await addon.td_client_destroy(client);
      }
    },

  "zero-timeout managed receives answer empty polls without waiting for the receiver":
    async () => {
      addon.load_tdjson(library);
      const client = addon.td_client_create(0);
      // A second open client keeps the receiver inside its 100 ms polls.
      const sibling = addon.td_client_create(1);
      for (let i = 0; i < 10; i++) {
        const start = process.hrtime.bigint();
        assert.equal(await addon.td_client_receive(client), null);
        assert.ok(Number(process.hrtime.bigint() - start) / 1e6 < 50);
      }
      // A tight poll loop must still yield to timers and I/O.
      let fired = false;
      setTimeout(() => (fired = true), 0);
      for (let polls = 0; !fired && polls < 100000; polls++)
        await addon.td_client_receive(client);
      assert.ok(fired, "zero-timeout polls starved the event loop");
      addon.td_client_send(client, '{"value":1}');
      let response = null;
      for (let i = 0; i < 200 && response === null; i++) {
        response = await addon.td_client_receive(client);
        if (response === null) await delay(5);
      }
      assert.equal(JSON.parse(response).value, 1);
      await Promise.all([
        addon.td_client_destroy(client),
        addon.td_client_destroy(sibling)
      ]);
      assert.equal(JSON.parse(addon.td_execute("stats")).managedClients, 0);
    }
};

module.exports = cases;

if (require.main === module) {
  addon = require(addonPath);
  const scenario = cases[process.argv[2]];
  assert.equal(typeof scenario, "function", "Unknown native addon test");
  scenario().then(
    () => console.log("PASS"),
    (error) => {
      console.error(error);
      process.exit(1);
    }
  );
}
