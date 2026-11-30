import { after, afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { SignJWT } from "jose";
import { io } from "socket.io-client";
import type { WirePreKeyBundle } from "@cipherchat/shared";
import { api, open, pair, register, startServer, closeAll, uniqueName, type TestServer } from "./helpers.js";

let server: TestServer;
before(async () => { server = await startServer(); });
afterEach(closeAll);
after(async () => { await server.stop(); });

const b64url = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

describe("authentication", () => {
  it("rejects missing, malformed and forged tokens on every relay route", async () => {
    const forgedSecret = await new SignJWT({}).setProtectedHeader({ alg: "HS256" })
      .setSubject("someone").setIssuer("cipherchat").setExpirationTime("1h")
      .sign(new TextEncoder().encode("x".repeat(48)));
    const algNone = `${b64url({ alg: "none", typ: "JWT" })}.${b64url({ sub: "someone", iss: "cipherchat", exp: 9999999999 })}.`;
    const expired = await new SignJWT({}).setProtectedHeader({ alg: "HS256" })
      .setSubject("someone").setIssuer("cipherchat").setIssuedAt(1).setExpirationTime(2)
      .sign(new TextEncoder().encode("x".repeat(48)));

    for (const token of [undefined, "garbage", forgedSecret, algNone, expired]) {
      for (const [method, path] of [
        ["GET", "/api/auth/me"], ["POST", "/api/relay/devices"], ["POST", "/api/relay/messages"],
        ["GET", "/api/relay/users/x/devices"], ["POST", "/api/relay/prekeys"], ["DELETE", "/api/relay/devices"]
      ] as const) {
        const { status } = await api(server.url, path, { method, ...(token ? { token } : {}) });
        assert.equal(status, 401, `${method} ${path} with ${token?.slice(0, 12) ?? "no token"}`);
      }
    }
  });

  it("rejects a socket connection without credentials or for someone else's device", async () => {
    const a = await register(server.url, "a");
    const b = await register(server.url, "b");
    await api(server.url, "/api/relay/devices", { token: a.token, body: { deviceId: 1 } });

    const attempt = (auth: Record<string, unknown>) =>
      new Promise<string>((resolve) => {
        const socket = io(server.url, { transports: ["websocket"], auth, reconnection: false });
        socket.on("connect", () => { socket.disconnect(); resolve("connected"); });
        socket.on("connect_error", (error) => { socket.disconnect(); resolve(error.message); });
      });

    assert.equal(await attempt({}), "UNAUTHORIZED");
    assert.equal(await attempt({ token: "nope", deviceId: 1 }), "UNAUTHORIZED");
    assert.equal(await attempt({ token: b.token, deviceId: 1 }), "UNAUTHORIZED", "b has no device 1");
    assert.equal(await attempt({ token: a.token, deviceId: "1" }), "UNAUTHORIZED", "deviceId must be a number");
    assert.equal(await attempt({ token: a.token, deviceId: 1 }), "connected");
  });
});

describe("account registration", () => {
  it("rejects duplicate usernames, including a different case", async () => {
    const name = uniqueName("dup");
    const first = await api(server.url, "/api/auth/register", { body: { username: name, password: "password-123" } });
    assert.equal(first.status, 201);
    for (const variant of [name, name.toUpperCase()]) {
      const again = await api<{ code: string }>(server.url, "/api/auth/register", { body: { username: variant, password: "password-123" } });
      assert.equal(again.status, 409);
      assert.equal(again.body.code, "USERNAME_TAKEN");
    }
  });

  it("validates usernames and passwords", async () => {
    for (const body of [
      { username: "ab", password: "password-123" },
      { username: "has space", password: "password-123" },
      { username: "semi;colon", password: "password-123" },
      { username: "x".repeat(33), password: "password-123" },
      { username: "'; DROP TABLE users;--", password: "password-123" },
      { username: uniqueName("v"), password: "short" },
      { username: uniqueName("v"), password: "x".repeat(129) },
      { username: 123, password: "password-123" },
      {}
    ]) {
      const { status } = await api(server.url, "/api/auth/register", { body });
      assert.equal(status, 400, JSON.stringify(body).slice(0, 60));
    }
  });

  it("logs in case-insensitively and rejects wrong credentials without revealing which part was wrong", async () => {
    const name = uniqueName("lg");
    await api(server.url, "/api/auth/register", { body: { username: name, password: "password-123" } });
    assert.equal((await api(server.url, "/api/auth/login", { body: { username: name.toUpperCase(), password: "password-123" } })).status, 200);
    const wrongPassword = await api<{ message: string }>(server.url, "/api/auth/login", { body: { username: name, password: "password-124" } });
    const unknownUser = await api<{ message: string }>(server.url, "/api/auth/login", { body: { username: uniqueName("no"), password: "password-124" } });
    assert.equal(wrongPassword.status, 401);
    assert.equal(unknownUser.status, 401);
    assert.equal(wrongPassword.body.message, unknownUser.body.message);
  });

  it("never returns password hashes", async () => {
    const auth = await register(server.url, "p");
    const me = await api<Record<string, unknown>>(server.url, "/api/auth/me", { token: auth.token });
    assert.deepEqual(Object.keys(me.body).sort(), ["createdAt", "id", "username"]);
    assert.doesNotMatch(JSON.stringify(auth), /scrypt/);
  });
});

describe("relay authorisation", () => {
  it("refuses envelopes with a spoofed sender or a sender device that is not yours", async () => {
    const { alice, bob } = await pair(server.url);
    const eve = await register(server.url, "e");
    await api(server.url, "/api/relay/devices", { token: eve.token, body: { deviceId: 1 } });
    const base = {
      targetUserId: bob.id, targetDeviceId: 1, ciphertext: { kind: "string", value: "x" },
      messageType: "ciphertext", deliveryClass: "user-visible", timestamp: Date.now()
    };
    const spoof = await api<{ code: string }>(server.url, "/api/relay/messages", { token: eve.token, body: { ...base, senderUserId: alice.id, senderDeviceId: 1 } });
    assert.equal(spoof.status, 403);
    const wrongDevice = await api(server.url, "/api/relay/messages", { token: eve.token, body: { ...base, senderUserId: eve.user.id, senderDeviceId: 4 } });
    assert.equal(wrongDevice.status, 403);
    await bob.inbox.settle(500);
    assert.equal(bob.inbox.messages.length, 0);
    await alice.chat.stop(); await bob.chat.stop();
  });

  it("scopes prekey upload, inventory and stale-key clearing to the caller's own devices", async () => {
    const { alice, bob } = await pair(server.url);
    const eve = await register(server.url, "e");
    const key = { type: "ecPreKey", keyId: 99999, publicKey: "AAAA" };
    // eve has no device 1, so these cannot touch alice's or bob's keys.
    assert.equal((await api(server.url, "/api/relay/prekeys", { token: eve.token, body: { deviceId: 1, keys: [key] } })).status, 404);
    assert.equal((await api(server.url, "/api/relay/devices/1/prekeys/inventory", { token: eve.token })).status, 404);
    assert.equal((await api(server.url, "/api/relay/devices/1/prekeys/clear-stale-kem", { token: eve.token, method: "POST" })).status, 404);
    // And bob's inventory is still intact.
    const inventory = await api<{ ecOneTimePreKeyCount: number }>(server.url, "/api/relay/devices/1/prekeys/inventory", { token: bob.auth.token });
    assert.ok(inventory.body.ecOneTimePreKeyCount > 0);
    await alice.chat.stop(); await bob.chat.stop();
  });

  it("does not let one user acknowledge (delete) another user's queued envelope", async () => {
    const { alice, bob } = await pair(server.url);
    const eve = await register(server.url, "e");
    await api(server.url, "/api/relay/devices", { token: eve.token, body: { deviceId: 1 } });
    await bob.chat.stop();
    await alice.chat.send(bob.id, "keep me");

    // Eve connects with her own device and acks every id she can guess/see.
    const eveSocket = io(server.url, { transports: ["websocket"], auth: { token: eve.token, deviceId: 1 } });
    await new Promise((resolve) => eveSocket.on("connect", resolve));
    eveSocket.emit("mailbox:ack", ["keep me", "00000000-0000-0000-0000-000000000000"]);
    await new Promise((resolve) => setTimeout(resolve, 500));
    eveSocket.disconnect();

    const bob2 = await open(server.url, bob.auth, { storage: bob.storage, inbox: bob.inbox, deviceId: 1 });
    assert.equal((await bob2.inbox.next(1)).text, "keep me");
    await alice.chat.stop(); await bob2.chat.stop();
  });

  it("rejects malformed JSON, oversized bodies and bad ids with 4xx (never 5xx)", async () => {
    const auth = await register(server.url, "m");
    assert.equal((await api(server.url, "/api/auth/login", { raw: "{not json" })).status, 400);
    assert.equal((await api(server.url, "/api/relay/messages", { token: auth.token, raw: JSON.stringify({ x: "y".repeat(3_000_000) }) })).status, 413);
    for (const path of [
      "/api/relay/users/%2e%2e%2f%2e%2e/devices", "/api/relay/users/'%20OR%201=1--/identity",
      "/api/relay/devices/abc/prekeys/inventory", "/api/relay/devices/0/prekeys/inventory",
      "/api/relay/devices/6/prekeys/inventory", "/api/relay/users/x/devices/9/bundle"
    ]) {
      const { status } = await api(server.url, path, { token: auth.token, method: path.endsWith("/bundle") ? "POST" : "GET" });
      assert.ok(status >= 400 && status < 500, `${path} -> ${status}`);
    }
    assert.equal((await api(server.url, "/api/relay/devices", { token: auth.token, body: { deviceId: 6 } })).status, 400);
    assert.equal((await api(server.url, "/api/relay/devices", { token: auth.token, body: { deviceId: "1; DROP" } })).status, 400);
  });

  it("hands out each one-time prekey at most once under concurrent bundle fetches", async () => {
    const { alice, bob } = await pair(server.url);
    const fetchers = await Promise.all(Array.from({ length: 6 }, () => register(server.url, "f")));
    const responses = await Promise.all(
      Array.from({ length: 120 }, (_, i) =>
        api<WirePreKeyBundle>(server.url, `/api/relay/users/${bob.id}/devices/1/bundle`, { token: fetchers[i % 6]!.token, method: "POST" })
      )
    );
    assert.ok(responses.every((r) => r.status === 200));
    const ec = responses.map((r) => r.body.ecOneTimePreKey?.keyId).filter((id) => id !== undefined);
    const kem = responses.map((r) => r.body.kemOneTimePreKey?.keyId).filter((id) => id !== undefined);
    assert.equal(new Set(ec).size, ec.length, "EC one-time prekey reused");
    assert.equal(new Set(kem).size, kem.length, "KEM one-time prekey reused");
    assert.ok(responses.every((r) => r.body.kemLastResortPreKey.keyId > 0), "always has a last-resort KEM key");
    await alice.chat.stop(); await bob.chat.stop();
  });
});

describe("user lookup", () => {
  it("requires login, 404s unknown users, and reports whether a user can receive messages yet", async () => {
    const asker = await register(server.url, "q");
    const target = await register(server.url, "t");
    const lookup = (name: string, token?: string) =>
      api<{ username: string; ready: boolean; code?: string }>(server.url, `/api/users/${name}`, token ? { token } : {});

    assert.equal((await lookup(target.user.id)).status, 401);
    assert.equal((await lookup("t_nobody_here", asker.token)).status, 404);
    assert.equal((await lookup("not%20valid", asker.token)).status, 400);

    const before = await lookup(target.user.id, asker.token);
    assert.deepEqual([before.status, before.body.ready], [200, false], "registered but never signed in on a device");

    await open(server.url, target);
    const after = await lookup(target.user.id, asker.token);
    assert.deepEqual([after.status, after.body.ready], [200, true]);
    assert.deepEqual(Object.keys(after.body).sort(), ["ready", "username"], "exposes nothing else");
  });
});

describe("rate limiting", () => {
  it("throttles repeated auth attempts with 429 and does not affect relay routes", async () => {
    const limited = await startServer({ AUTH_RATE_LIMIT: "5" });
    try {
      const auth = await register(limited.url, "rl");
      const statuses: number[] = [];
      for (let i = 0; i < 12; i += 1) {
        statuses.push((await api(limited.url, "/api/auth/login", { body: { username: "t_nobody_here", password: "password-123" } })).status);
      }
      assert.ok(statuses.includes(429), `expected a 429, got ${statuses.join(",")}`);
      assert.equal(statuses[0], 401);
      assert.equal((await api(limited.url, "/api/relay/users/t_nobody_here/devices", { token: auth.token })).status, 200);
    } finally {
      await limited.stop();
    }
  });
});
