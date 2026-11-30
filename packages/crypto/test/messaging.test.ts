import { after, afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { inMemoryStore } from "@open-e2ee/signal-protocol-sdk/local/store/memory";
import { open, pair, register, startServer, closeAll, type TestServer } from "./helpers.js";

let server: TestServer;
before(async () => { server = await startServer(); });
afterEach(closeAll);
after(async () => { await server.stop(); });

describe("messaging", () => {
  it("delivers unicode, emoji and multi-line text unchanged", async () => {
    const { alice, bob } = await pair(server.url);
    const samples = ["héllo wörld", "日本語のメッセージ", "emoji 🔐🚀👨‍👩‍👧", "line1\nline2\n\ttabbed", "  spaces  ", "<script>alert(1)</script>"];
    for (const text of samples) await alice.chat.send(bob.id, text);
    await bob.inbox.next(samples.length);
    assert.deepEqual(bob.inbox.texts(), samples);
    await alice.chat.stop(); await bob.chat.stop();
  });

  it("delivers a long message (50k characters)", async () => {
    const { alice, bob } = await pair(server.url);
    const long = "x".repeat(50_000);
    await alice.chat.send(bob.id, long);
    assert.equal((await bob.inbox.next(1)).text, long);
    await alice.chat.stop(); await bob.chat.stop();
  });

  it("delivers 40 rapid messages once each and in order", async () => {
    const { alice, bob } = await pair(server.url);
    const texts = Array.from({ length: 40 }, (_, i) => `m${i}`);
    for (const text of texts) await alice.chat.send(bob.id, text);
    await bob.inbox.next(texts.length);
    await bob.inbox.settle();
    assert.deepEqual(bob.inbox.texts(), texts, "no loss or reordering");
    assert.equal(bob.inbox.messages.length, texts.length, "no redelivery without a reconnect");
    await alice.chat.stop(); await bob.chat.stop();
  });

  it("handles both sides sending the first message at the same moment", async () => {
    const { alice, bob } = await pair(server.url);
    await Promise.all([alice.chat.send(bob.id, "from alice"), bob.chat.send(alice.id, "from bob")]);
    assert.equal((await bob.inbox.next(1)).text, "from alice");
    assert.equal((await alice.inbox.next(1)).text, "from bob");
    // The conversation must still work afterwards.
    await alice.chat.send(bob.id, "after the race");
    await bob.chat.send(alice.id, "me too");
    assert.equal((await bob.inbox.next(2)).text, "after the race");
    assert.equal((await alice.inbox.next(2)).text, "me too");
    await alice.chat.stop(); await bob.chat.stop();
  });

  it("handles simultaneous bursts in both directions", async () => {
    const { alice, bob } = await pair(server.url);
    await alice.chat.send(bob.id, "hello"); await bob.inbox.next(1);
    await bob.chat.send(alice.id, "hi"); await alice.inbox.next(1);
    const a = Array.from({ length: 15 }, (_, i) => `a${i}`);
    const b = Array.from({ length: 15 }, (_, i) => `b${i}`);
    await Promise.all([
      (async () => { for (const t of a) await alice.chat.send(bob.id, t); })(),
      (async () => { for (const t of b) await bob.chat.send(alice.id, t); })()
    ]);
    await bob.inbox.next(16); await alice.inbox.next(16);
    assert.deepEqual(bob.inbox.texts().slice(1), a);
    assert.deepEqual(alice.inbox.texts().slice(1), b);
    await alice.chat.stop(); await bob.chat.stop();
  });

  it("queues several messages for an offline recipient and delivers them in order", async () => {
    const { alice, bob } = await pair(server.url);
    await alice.chat.send(bob.id, "first"); await bob.inbox.next(1);
    await bob.chat.stop();
    const queued = ["q1", "q2", "q3", "q4", "q5"];
    for (const text of queued) await alice.chat.send(bob.id, text);
    const bob2 = await open(server.url, bob.auth, { storage: bob.storage, inbox: bob.inbox, deviceId: 1 });
    await bob2.inbox.next(1 + queued.length);
    await bob2.inbox.settle();
    assert.deepEqual(bob2.inbox.texts(), ["first", ...queued]);
    await alice.chat.stop(); await bob2.chat.stop();
  });

  it("keeps conversations with different people separate", async () => {
    const { alice, bob } = await pair(server.url);
    const carol = await open(server.url, await register(server.url, "c"));
    await alice.chat.send(bob.id, "for bob");
    await alice.chat.send(carol.id, "for carol");
    await carol.chat.send(alice.id, "carol here");
    assert.equal((await bob.inbox.next(1)).text, "for bob");
    assert.equal((await carol.inbox.next(1)).text, "for carol");
    assert.equal((await alice.inbox.next(1)).from, carol.id);
    await bob.inbox.settle(500);
    assert.equal(bob.inbox.messages.length, 1);
    await alice.chat.stop(); await bob.chat.stop(); await carol.chat.stop();
  });

  it("restores the conversation after the client restarts with the same store", async () => {
    const { alice, bob } = await pair(server.url);
    await alice.chat.send(bob.id, "one"); await bob.inbox.next(1);
    await bob.chat.send(alice.id, "two"); await alice.inbox.next(1);
    // Both reload (new client object, same persisted keys and sessions).
    await alice.chat.stop(); await bob.chat.stop();
    const alice2 = await open(server.url, alice.auth, { storage: alice.storage, inbox: alice.inbox, deviceId: 1 });
    const bob2 = await open(server.url, bob.auth, { storage: bob.storage, inbox: bob.inbox, deviceId: 1 });
    await alice2.chat.send(bob.id, "three"); await bob2.inbox.next(2);
    await bob2.chat.send(alice.id, "four"); await alice2.inbox.next(2);
    assert.deepEqual(bob2.inbox.texts(), ["one", "three"]);
    assert.deepEqual(alice2.inbox.texts(), ["two", "four"]);
    await alice2.chat.stop(); await bob2.chat.stop();
  });

  it("works for a client that never passes a deviceId, repeatedly (no linked-device drift)", async () => {
    const auth = await register(server.url, "r");
    const storage = inMemoryStore();
    for (let i = 0; i < 3; i += 1) {
      const peer = await open(server.url, auth, { storage });
      assert.equal(peer.chat.deviceId, 1);
      await peer.chat.stop();
    }
  });
});
