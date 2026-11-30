import { ProtocolAddress, createSignalProtocolClient } from "@open-e2ee/signal-protocol-sdk";
import type { SignalProtocolLocalStore } from "@open-e2ee/signal-protocol-sdk/local/store";
import type { SignalProtocolRelayConnectionState } from "@open-e2ee/signal-protocol-sdk/remote/signal-relay";
import { ContactIdentityChangedError, RelayHttpError } from "./errors.js";
import { CipherChatRelay } from "./transport.js";

const PRIMARY_DEVICE_ID = 1;

export interface ReceivedMessage {
  id: string;
  from: string;
  text: string;
  // Sender's clock, epoch ms.
  sentAt: number;
  receivedAt: number;
}

export interface SentMessage {
  id: string;
  to: string;
  text: string;
  sentAt: number;
}

export interface CipherChatOptions {
  serverUrl: string;
  userId: string;
  // Read on every request, so a re-login can swap the token.
  getToken: () => string;
  // Device-local protocol state: identity keys, prekeys, sessions.
  storage: SignalProtocolLocalStore;
  // Multi-device is not supported: the SDK treats any id above 1 as a linked
  // device that needs an identity imported from the primary. Leave unset.
  deviceId?: number;
  onDeviceAssigned?: (deviceId: number) => void;
  // Registered before the mailbox opens, so no decrypted message is dropped.
  // The relay is acknowledged once this resolves; persist the message here.
  onMessage: (message: ReceivedMessage) => void | Promise<void>;
  // Receive-side failures the sender cannot see (an undecryptable message, a
  // changed contact identity). Without this they would be silent.
  onProblem?: (problem: CipherChatProblem) => void;
}

export interface CipherChatProblem {
  // "identity-changed": a message from `peer` was refused because their keys
  // changed; it is lost until they resend, and later ones stay blocked until
  // acceptIdentityChange(peer).
  kind: "identity-changed" | "decryption" | "encryption" | "delivery" | "relay";
  // Who the failure concerns, when the SDK says.
  peer?: string;
  message: string;
  error: Error;
}

export interface CipherChat {
  readonly userId: string;
  readonly deviceId: number;
  // Throws ContactIdentityChangedError when the recipient's keys changed.
  send(to: string, text: string): Promise<SentMessage>;
  // Trusts the identity the server currently holds for `peer` and resets the
  // sessions bound to the old one.
  acceptIdentityChange(peer: string): Promise<void>;
  onConnectionState(
    listener: (state: SignalProtocolRelayConnectionState) => void
  ): () => void;
  stop(): Promise<void>;
}

// The SDK wraps transport failures ("Failed to sync with server"); callers
// need the server's own error (for example IDENTITY_MISMATCH) to react to it.
function relayCause(error: unknown): RelayHttpError | undefined {
  for (let depth = 0, current: unknown = error; current && depth < 6; depth += 1) {
    if (current instanceof RelayHttpError) return current;
    const wrapped = current as { originalError?: unknown; cause?: unknown; context?: { originalError?: unknown } };
    current = wrapped.originalError ?? wrapped.context?.originalError ?? wrapped.cause;
  }
  return undefined;
}

// Opens this device's encrypted session layer: registers the device with the
// server, publishes PQXDH prekeys, and starts receiving. PQXDH session setup
// and the Double Ratchet (with the ML-KEM Braid) run inside the SDK.
export async function createCipherChat(options: CipherChatOptions): Promise<CipherChat> {
  const relay = new CipherChatRelay({
    serverUrl: options.serverUrl,
    getToken: options.getToken
  });

  // Always the primary device, so a fresh install creates its own identity.
  const deviceId = await relay.registerDevice(options.userId, {
    deviceId: options.deviceId ?? PRIMARY_DEVICE_ID
  });
  options.onDeviceAssigned?.(deviceId);

  // Generates identity and prekeys on first run and syncs them to the server.
  const signal = await createSignalProtocolClient({
    identity: { userId: options.userId, deviceId },
    adapters: { storage: options.storage, relay }
  });

  // create() logs a failed first sync and carries on, which would leave a
  // client that looks healthy but never published its keys. Surface it.
  try {
    await signal.syncToServer();
  } catch (error) {
    await signal.stop().catch(() => undefined);
    throw relayCause(error) ?? error;
  }

  signal.registerHook("onMessageDecrypted", async (message) => {
    await options.onMessage({
      id: message.messageId,
      from: message.senderId,
      text: message.content,
      sentAt: message.timestamp,
      receivedAt: message.receivedAt
    });
  });

  const report = (kind: CipherChatProblem["kind"], sessionId: string | undefined, error: Error) =>
    options.onProblem?.({
      kind: kind === "decryption" && (error as { code?: string }).code === "UNTRUSTED_IDENTITY"
        ? "identity-changed"
        : kind,
      ...(sessionId ? { peer: sessionId.split(":")[0] ?? sessionId } : {}),
      message: error.message,
      error
    });
  signal.registerHook("onDecryptionError", (sessionId, error) => report("decryption", sessionId, error));
  signal.registerHook("onEncryptionError", (sessionId, error) => report("encryption", sessionId, error));
  signal.registerHook("onRelayProtocolError", (error) => report("relay", undefined, error));
  signal.registerHook("onDeliveryError", (event) =>
    report("delivery", undefined, new Error(`delivery error: ${JSON.stringify(event).slice(0, 200)}`))
  );

  signal.startRelaySubscription();

  // True when the server's identity for `peer` differs from the one pinned here.
  async function identityChanged(peer: string): Promise<boolean> {
    const [published, pinned] = await Promise.all([
      relay.getIdentityKey(peer),
      options.storage.getContactIdentity(ProtocolAddress.create(peer, 1), "aci")
    ]);
    if (!published || !pinned) return false;
    return (
      published.x25519PublicKey !== pinned.identity.x25519PublicKey ||
      published.ed25519PublicKey !== pinned.identity.ed25519PublicKey
    );
  }

  return {
    userId: options.userId,
    deviceId,

    async send(to, text) {
      try {
        const result = await signal.send(to, text);
        return { id: result.clientMessageId, to, text, sentAt: result.clientTimestamp };
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (
          (code === "SESSION_ESTABLISHMENT_FAILED" || code === "UNTRUSTED_IDENTITY") &&
          (await identityChanged(to))
        ) {
          throw new ContactIdentityChangedError(to);
        }
        throw error;
      }
    },

    async acceptIdentityChange(peer) {
      const identity = await relay.getIdentityKey(peer);
      if (!identity) throw new Error(`${peer} has no published identity`);
      await signal.acceptIdentityRotation(peer, identity);
    },

    onConnectionState: (listener) => relay.subscribeRelayConnectionState(listener),

    async stop() {
      signal.stopRelaySubscription();
      await signal.stop();
    }
  };
}

// Forgets this account's device(s), prekeys and identity on the server. Use it
// when the local keys are gone, so a fresh install can publish a new identity.
export async function resetAccountKeys(options: {
  serverUrl: string;
  getToken: () => string;
}): Promise<void> {
  await new CipherChatRelay(options).removeAllDevices();
}
