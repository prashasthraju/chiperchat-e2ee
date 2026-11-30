import {
  createCipherChat,
  openBrowserDevice,
  type CipherChat
} from "@cipherchat/crypto";
import { SERVER_URL } from "./config";
import { addMessage } from "./history";
import { reportProblem } from "./problems";

interface Started {
  chat: CipherChat;
  unlock: () => void;
}

interface Entry {
  userId: string;
  promise: Promise<Started>;
  refs: number;
  stopTimer: ReturnType<typeof setTimeout> | undefined;
  waiting: boolean;
  waitingListeners: Set<() => void>;
}

let entry: Entry | undefined;

// Only one tab per account may run the client: two tabs would decrypt the same
// envelopes against one shared ratchet state. Other tabs wait here and take
// over when the active tab closes.
async function acquireTabLock(userId: string, onWaiting: () => void): Promise<() => void> {
  if (!("locks" in navigator)) return () => undefined;

  const name = `cipherchat-client:${userId}`;
  return new Promise((resolve) => {
    const grant = (lock: Lock | null) => {
      if (lock === null) return undefined;
      let release!: () => void;
      const held = new Promise<void>((done) => (release = done));
      resolve(release);
      return held;
    };

    void navigator.locks.request(name, { ifAvailable: true }, async (lock) => {
      if (lock) return grant(lock);
      onWaiting();
      await navigator.locks.request(name, grant);
      return undefined;
    });
  });
}

async function start(userId: string, getToken: () => string, onWaiting: () => void): Promise<Started> {
  const unlock = await acquireTabLock(userId, onWaiting);
  try {
    const device = await openBrowserDevice(userId);
    const chat = await createCipherChat({
      serverUrl: SERVER_URL,
      userId,
      getToken,
      storage: device.storage,
      ...(device.deviceId === undefined ? {} : { deviceId: device.deviceId }),
      onDeviceAssigned: device.remember,
      onMessage: (message) =>
        addMessage(userId, {
          id: message.id,
          peer: message.from,
          direction: "in",
          text: message.text,
          at: message.sentAt,
          receivedAt: Date.now()
        }),
      onProblem: (problem) => {
        if (!problem.peer) return;
        if (problem.kind === "identity-changed") {
          reportProblem(userId, {
            peer: problem.peer,
            kind: "identity-changed",
            message: `${problem.peer}'s security keys changed, so a message from them was blocked.`
          });
        } else if (problem.kind === "decryption") {
          reportProblem(userId, {
            peer: problem.peer,
            kind: "decryption",
            message: `A message from ${problem.peer} couldn't be decrypted.`
          });
        }
      }
    });
    return { chat, unlock };
  } catch (error) {
    unlock();
    throw error;
  }
}

function shutdown(promise: Promise<Started>): void {
  void promise
    .then(({ chat, unlock }) => chat.stop().finally(unlock))
    .catch(() => undefined);
}

// One CipherChat per signed-in user for the whole page. Components lease it;
// the client is stopped only after the last lease is released, which also
// keeps React StrictMode's mount/unmount/mount from opening two clients that
// would race to create the same identity keys.
export function acquireChat(userId: string, getToken: () => string, onWaiting: () => void) {
  if (entry && entry.userId !== userId) {
    const previous = entry;
    entry = undefined;
    shutdown(previous.promise);
  }

  if (!entry) {
    const created: Entry = {
      userId,
      promise: undefined as unknown as Promise<Started>,
      refs: 0,
      stopTimer: undefined,
      waiting: false,
      waitingListeners: new Set()
    };
    created.promise = start(userId, getToken, () => {
      created.waiting = true;
      created.waitingListeners.forEach((listener) => listener());
    });
    // A failed start must not be cached, or retrying would reuse the failure.
    created.promise.catch(() => {
      if (entry === created) entry = undefined;
    });
    entry = created;
  }

  const lease = entry;
  clearTimeout(lease.stopTimer);
  lease.refs += 1;
  lease.waitingListeners.add(onWaiting);
  if (lease.waiting) onWaiting();

  return {
    promise: lease.promise.then(({ chat }) => chat),
    release() {
      lease.waitingListeners.delete(onWaiting);
      lease.refs -= 1;
      if (lease.refs > 0) return;

      lease.stopTimer = setTimeout(() => {
        if (entry === lease) entry = undefined;
        shutdown(lease.promise);
      }, 0);
    }
  };
}
