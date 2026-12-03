// Teaching trace (not part of the app): runs two real clients against a running
// server and prints what actually crosses the wire and how the ratchet state
// moves. Secrets are never printed in full, only sizes and short fingerprints.
//   SERVER_URL=http://localhost:3000 npx tsx scripts/trace.ts
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { ProtocolAddress } from "@open-e2ee/signal-protocol-sdk";
import { inMemoryStore } from "@open-e2ee/signal-protocol-sdk/local/store/memory";
import type { AuthResponse } from "@cipherchat/shared";
import pg from "pg";
import { createCipherChat, resetAccountKeys, ContactIdentityChangedError, type ReceivedMessage } from "../src/index.js";

const serverUrl = process.env["SERVER_URL"] ?? "http://localhost:3000";
const suffix = Math.random().toString(36).slice(2, 6);
const events: Record<string, unknown>[] = [];
const log = (e: Record<string, unknown>) => { events.push(e); console.log(JSON.stringify(e)); };
const fp = (s: unknown) => createHash("sha256").update(String(s)).digest("hex").slice(0, 10);

// Record every HTTP call the clients make.
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  const res = await realFetch(input, init);
  if (url.pathname.startsWith("/api/relay")) {
    let body: any; try { body = init?.body ? JSON.parse(init.body) : undefined; } catch {}
    const clone = res.clone(); let resp: any; try { resp = await clone.json(); } catch {}
    log({ t: "http", method: init?.method ?? "GET", path: url.pathname, status: res.status, req: summarise(url.pathname, body), res: summariseRes(url.pathname, resp) });
  }
  return res;
}) as typeof fetch;

function keyInfo(k: any) { return k ? { keyId: k.keyId, publicKeyChars: String(k.publicKey).length, signatureChars: k.signature ? String(k.signature).length : undefined } : null; }
function summarise(path: string, b: any) {
  if (!b) return undefined;
  if (path.endsWith("/identity")) return { registrationId: b.registrationId, x25519PublicKeyChars: b.identity.x25519PublicKey.length, ed25519PublicKeyChars: b.identity.ed25519PublicKey.length };
  if (path.endsWith("/prekeys")) { const c: Record<string, number> = {}; for (const k of b.keys) c[k.type] = (c[k.type] ?? 0) + 1; const sample: Record<string, unknown> = {}; for (const k of b.keys) sample[k.type] ??= { publicKeyChars: k.publicKey.length, signed: !!k.signature }; return { counts: c, sample }; }
  if (path.endsWith("/messages")) return { messageType: b.messageType, deliveryClass: b.deliveryClass, ciphertextKind: b.ciphertext.kind, ciphertextChars: b.ciphertext.value.length, ciphertextHead: b.ciphertext.value.slice(0, 24) + "…", hasRecipientRegistrationId: b.recipientRegistrationId !== undefined };
  return undefined;
}
function summariseRes(path: string, r: any) {
  if (!r) return undefined;
  if (path.endsWith("/bundle")) return { registrationId: r.registrationId, ecSignedPreKey: keyInfo(r.ecSignedPreKey), ecOneTimePreKey: r.ecOneTimePreKey ? { keyId: r.ecOneTimePreKey.keyId, publicKeyChars: r.ecOneTimePreKey.publicKey.length } : null, kemLastResortPreKey: keyInfo(r.kemLastResortPreKey), kemOneTimePreKey: keyInfo(r.kemOneTimePreKey) };
  if (path.endsWith("/inventory")) return { ecOneTimePreKeyCount: r.ecOneTimePreKeyCount, kemOneTimePreKeyCount: r.kemOneTimePreKeyCount };
  return undefined;
}

async function register(username: string): Promise<AuthResponse> {
  const r = await realFetch(`${serverUrl}/api/auth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password: "trace-password-1" }) });
  return (await r.json()) as AuthResponse;
}
const inboxOf = () => { const m: ReceivedMessage[] = []; let wake: (() => void) | undefined; return { m, push: (x: ReceivedMessage) => { m.push(x); wake?.(); }, async until(n: number) { while (m.length < n) await new Promise<void>((r) => { wake = r; setTimeout(r, 200); }); } }; };

const [a, b] = await Promise.all([register(`alice_${suffix}`), register(`bob_${suffix}`)]);
const aStore = inMemoryStore(), bStore = inMemoryStore(), aBox = inboxOf(), bBox = inboxOf();
const open = (auth: AuthResponse, storage: any, box: any) => createCipherChat({ serverUrl, userId: auth.user.id, getToken: () => auth.token, storage, onMessage: (m) => box.push(m) });

async function snapshot(label: string, who: string, store: any, peer: string) {
  const rec: any = await store.getSessionRecord(ProtocolAddress.create(peer, 1));
  const s: any = rec?.currentSession;
  if (!s) return log({ t: "state", label, who, note: "no session", recordKeys: rec ? Object.keys(rec) : null });
  log({ t: "state", label, who, DHs_pub: String(s.DHs?.publicKey ?? "").slice(0, 12) + "…", DHr: s.DHr ? String(s.DHr).slice(0, 12) + "…" : null, RK_fp: fp(s.RK), CKs_fp: s.CKs ? fp(s.CKs) : null, CKr_fp: s.CKr ? fp(s.CKr) : null, Ns: s.Ns, Nr: s.Nr, PN: s.PN, tripleRatchet: s.tripleRatchet ? { enabled: s.tripleRatchet.enabled, epoch: s.tripleRatchet.spqrState?.epoch, spqrKeys: Object.keys(s.tripleRatchet.spqrState ?? {}).slice(0, 14), spqrNode: s.tripleRatchet.spqrState?.braid?.state ?? s.tripleRatchet.spqrState?.scka?.state ?? undefined } : null, unacknowledgedPreKeyMessage: s.unacknowledgedPreKeyMessage });
}

const aliceChat = await open(a, aStore, aBox);
const bobChat = await open(b, bStore, bBox);
log({ t: "ready", alice: a.user.id, bob: b.user.id });

log({ t: "step", n: 1, what: "alice -> bob: first message (PQXDH + session init)" });
await aliceChat.send(b.user.id, "hello bob"); await bBox.until(1);
await snapshot("after alice sends #1", "alice", aStore, b.user.id);
await snapshot("after bob receives #1", "bob", bStore, a.user.id);

log({ t: "step", n: 2, what: "bob -> alice: reply (first DH ratchet turn)" });
await bobChat.send(a.user.id, "hi alice"); await aBox.until(1);
await snapshot("after bob replies", "bob", bStore, a.user.id);
await snapshot("after alice receives reply", "alice", aStore, b.user.id);

log({ t: "step", n: 3, what: "alice -> bob x2 (same sending chain, symmetric ratchet only)" });
await aliceChat.send(b.user.id, "second"); await aliceChat.send(b.user.id, "third"); await bBox.until(3);
await snapshot("after alice sends #3,#4", "alice", aStore, b.user.id);
await snapshot("after bob receives #3,#4", "bob", bStore, a.user.id);

log({ t: "step", n: 4, what: "bob -> alice (new DH ratchet turn)" });
await bobChat.send(a.user.id, "reply 2"); await aBox.until(2);
await snapshot("after bob sends", "bob", bStore, a.user.id);
await snapshot("after alice receives", "alice", aStore, b.user.id);

const db = new pg.Pool({ host: "localhost", port: 5433, database: "cipherchat", user: "cipherchat", password: process.env["POSTGRES_PASSWORD"] ?? "cipherchat_dev_password" });
const dbView = async (label: string) => {
  const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
  const ids = [a.user.id, b.user.id];
  const [users, identities, prekeys, envelopes] = await Promise.all([
    q("SELECT username, split_part(password_hash,'$',1) AS scheme, length(password_hash) AS hash_len FROM users WHERE username = ANY($1)", [ids]),
    q("SELECT user_id, length(x25519_public_key) AS x_len, length(ed25519_public_key) AS ed_len FROM identities WHERE user_id = ANY($1)", [ids]),
    q("SELECT user_id, type, count(*)::int AS n FROM prekeys WHERE user_id = ANY($1) GROUP BY 1,2 ORDER BY 1,2", [ids]),
    q("SELECT target_user_id, sender_user_id, length(payload->'ciphertext'->>'value') AS ct_chars, payload->>'messageType' AS message_type, left(payload->'ciphertext'->>'value', 20) AS ct_head, (payload::text LIKE '%hello%' OR payload::text LIKE '%away%') AS contains_plaintext FROM envelopes WHERE target_user_id = ANY($1)", [ids])
  ]);
  log({ t: "db", label, users, identities, prekeys, envelopes });
};

log({ t: "step", n: 5, what: "bob goes offline, alice sends: server queues ciphertext only" });
await bobChat.stop();
await aliceChat.send(b.user.id, "while you were away");
await new Promise((r) => setTimeout(r, 500));
await dbView("bob offline, one envelope queued");
const bobChat2 = await open(b, bStore, bBox);
await bBox.until(4); await new Promise((r) => setTimeout(r, 800));
await dbView("bob back online, envelope acked and deleted");

log({ t: "step", n: 6, what: "bob loses his keys (new install): identity changes, alice is blocked until she trusts" });
await bobChat2.stop();
await resetAccountKeys({ serverUrl, getToken: () => b.token });
const bStore2 = inMemoryStore(); const bBox2 = inboxOf();
const bobChat3 = await open(b, bStore2, bBox2);
try { await aliceChat.send(b.user.id, "are you there?"); log({ t: "result", note: "send unexpectedly succeeded" }); }
catch (e) { log({ t: "result", note: "send refused", error: (e as Error).constructor.name, isIdentityChanged: e instanceof ContactIdentityChangedError }); }
await aliceChat.acceptIdentityChange(b.user.id);
await aliceChat.send(b.user.id, "welcome back"); await bBox2.until(1);
await snapshot("after trust + fresh PQXDH session (alice)", "alice", aStore, b.user.id);
await snapshot("after trust + fresh PQXDH session (bob)", "bob", bStore2, a.user.id);

log({ t: "step", n: 7, what: "sign-out / close tab: clients stop, sockets close; session state stays on disk" });
await aliceChat.stop(); await bobChat3.stop(); await db.end();
writeFileSync(process.env["TRACE_OUT"] ?? "/tmp/trace.json", JSON.stringify(events, null, 2));
process.exit(0);
