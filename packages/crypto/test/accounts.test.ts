import { after, afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { inMemoryStore } from "@open-e2ee/signal-protocol-sdk/local/store/memory";
import { ContactIdentityChangedError, RelayHttpError, resetAccountKeys, type CipherChatProblem } from "../src/index.js";
import { api, open, pair, register, startServer, closeAll, type TestServer } from "./helpers.js";

let server: TestServer;
before(async () => { server = await startServer(); });
afterEach(closeAll);
after(async () => { await server.stop(); });

describe("account and device lifecycle", () => {
  it("starts as device 1 even when the account has stray devices 1-3 registered", async () => {
    const auth = await register(server.url, "s");
    for (const deviceId of [1, 2, 3]) {
      await api(server.url, "/api/relay/devices", { token: auth.token, body: { deviceId } });
    }
    const peer = await open(server.url, auth);
    assert.equal(peer.chat.deviceId, 1);
    const other = await open(server.url, await register(server.url, "o"));
    await peer.chat.send(other.id, "works");
    assert.equal((await other.inbox.next(1)).text, "works");
    await peer.chat.stop(); await other.chat.stop();
  });

  it("starts after a half-registered device (registered, identity never provisioned)", async () => {
    const auth = await register(server.url, "h");
    await api(server.url, "/api/relay/devices", { token: auth.token, body: { deviceId: 1 } });
    const peer = await open(server.url, auth);
    const other = await open(server.url, await register(server.url, "o"));
    await other.chat.send(peer.id, "hello half");
    assert.equal((await peer.inbox.next(1)).text, "hello half");
    await peer.chat.stop(); await other.chat.stop();
  });

  it("a second install of the same account fails clearly, and resetAccountKeys recovers", async () => {
    const auth = await register(server.url, "d");
    const first = await open(server.url, auth);
    await first.chat.stop();

    await assert.rejects(
      open(server.url, auth, { storage: inMemoryStore() }),
      (error: unknown) => error instanceof RelayHttpError && error.code === "IDENTITY_MISMATCH"
    );

    await resetAccountKeys({ serverUrl: server.url, getToken: () => auth.token });
    const fresh = await open(server.url, auth, { storage: inMemoryStore() });
    const other = await open(server.url, await register(server.url, "o"));
    await other.chat.send(fresh.id, "reachable again");
    assert.equal((await fresh.inbox.next(1)).text, "reachable again");
    await fresh.chat.stop(); await other.chat.stop();
  });

  it("after a key reset, the sender is told the keys changed, can trust them, and the chat resumes both ways", async () => {
    const { alice, bob } = await pair(server.url);
    await alice.chat.send(bob.id, "before reset"); await bob.inbox.next(1);
    await bob.chat.send(alice.id, "ack"); await alice.inbox.next(1);
    await bob.chat.stop();

    await resetAccountKeys({ serverUrl: server.url, getToken: () => bob.auth.token });
    const bob2 = await open(server.url, bob.auth, { storage: inMemoryStore() });

    // Not silently dropped and not an opaque failure: a typed, actionable error.
    await assert.rejects(alice.chat.send(bob.id, "blocked"), (error: unknown) =>
      error instanceof ContactIdentityChangedError && error.peer === bob.id);

    await alice.chat.acceptIdentityChange(bob.id);
    await alice.chat.send(bob.id, "after trusting");
    assert.equal((await bob2.inbox.next(1)).text, "after trusting");
    await bob2.chat.send(alice.id, "welcome back");
    assert.equal((await alice.inbox.next(2)).text, "welcome back");
  });

  it("when the user with new keys writes first, the receiver is told (not silently dropped) and recovers after trusting", async () => {
    const { alice, bob } = await pair(server.url);
    await alice.chat.send(bob.id, "hi"); await bob.inbox.next(1);
    await bob.chat.send(alice.id, "hi back"); await alice.inbox.next(1);
    await alice.chat.stop();
    const problems: CipherChatProblem[] = [];
    const alice2 = await open(server.url, alice.auth, { storage: alice.storage, inbox: alice.inbox, deviceId: 1, onProblem: (p) => problems.push(p) });
    await bob.chat.stop();

    await resetAccountKeys({ serverUrl: server.url, getToken: () => bob.auth.token });
    const bob2 = await open(server.url, bob.auth, { storage: inMemoryStore() });

    await bob2.chat.send(alice.id, "I reinstalled");
    await new Promise((resolve) => setTimeout(resolve, 2500));
    assert.ok(problems.some((p) => p.kind === "identity-changed" && p.peer === bob.id),
      `expected an identity-changed problem, got ${JSON.stringify(problems.map((p) => [p.kind, p.peer, p.message]))}`);
    assert.deepEqual(alice.inbox.uniqueTexts(), ["hi back"], "the blocked message must not be delivered");

    await alice2.chat.acceptIdentityChange(bob.id);
    await bob2.chat.send(alice.id, "resent after trust");
    await alice.inbox.settle(1500);
    assert.deepEqual(alice.inbox.uniqueTexts(), ["hi back", "resent after trust"]);
  });

  it("sending to an unknown user rejects instead of hanging", async () => {
    const { alice } = await pair(server.url);
    await assert.rejects(
      Promise.race([
        alice.chat.send("t_nobody_exists", "hi"),
        new Promise((_, reject) => setTimeout(() => reject(new Error("hung")), 15_000))
      ]),
      (error: unknown) => !(error instanceof Error && error.message === "hung")
    );
    await alice.chat.stop();
  });

  it("sending to a registered user who never set up chat rejects instead of hanging", async () => {
    const { alice } = await pair(server.url);
    const ghost = await register(server.url, "g");
    await assert.rejects(
      Promise.race([
        alice.chat.send(ghost.user.id, "hi"),
        new Promise((_, reject) => setTimeout(() => reject(new Error("hung")), 15_000))
      ]),
      (error: unknown) => !(error instanceof Error && error.message === "hung")
    );
    await alice.chat.stop();
  });

  it("delivers to a user who sets up chat after the message was attempted", async () => {
    const { alice } = await pair(server.url);
    const late = await register(server.url, "l");
    await alice.chat.send(late.user.id, "too early").catch(() => undefined);
    const lateChat = await open(server.url, late);
    await alice.chat.send(late.user.id, "now it works");
    const received = await lateChat.inbox.next(1);
    assert.equal(received.text, "now it works");
    await alice.chat.stop(); await lateChat.chat.stop();
  });
});
