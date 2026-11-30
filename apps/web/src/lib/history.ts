// Decrypted messages live in this browser only. The relay deletes ciphertext
// once it is acknowledged, so this is the sole copy of the conversation.
export type MessageStatus = "sending" | "sent" | "failed";

export interface ChatMessage {
  id: string;
  peer: string;
  direction: "in" | "out";
  text: string;
  // Sender's clock, epoch ms. Used for ordering.
  at: number;
  // Outgoing only.
  status?: MessageStatus;
  error?: string;
  // Incoming only: this device's clock when it arrived, for unread tracking.
  receivedAt?: number;
}

export interface HistoryState {
  messages: ChatMessage[];
  // Per peer: local time up to which incoming messages have been seen.
  lastRead: Record<string, number>;
}

const EMPTY: HistoryState = { messages: [], lastRead: {} };

const cache = new Map<string, HistoryState>();
const listeners = new Map<string, Set<() => void>>();

const storageKey = (userId: string) => `cipherchat:history:${userId}`;

function read(userId: string): HistoryState {
  try {
    const raw = localStorage.getItem(storageKey(userId));
    if (!raw) return EMPTY;

    const parsed = JSON.parse(raw) as HistoryState | ChatMessage[];
    // Earlier builds stored a bare array and had no read tracking.
    const state: HistoryState = Array.isArray(parsed)
      ? {
          messages: parsed,
          lastRead: Object.fromEntries(parsed.map((m) => [m.peer, Date.now()]))
        }
      : parsed;

    // A send that was in flight when the page closed will never finish.
    return {
      ...state,
      messages: state.messages.map((m) =>
        m.status === "sending" ? { ...m, status: "failed", error: "Not sent" } : m
      )
    };
  } catch {
    return EMPTY;
  }
}

// Returns the same object until something changes, as useSyncExternalStore needs.
export function getHistory(userId: string): HistoryState {
  let state = cache.get(userId);
  if (!state) {
    state = read(userId);
    cache.set(userId, state);
  }
  return state;
}

function commit(userId: string, next: HistoryState): void {
  cache.set(userId, next);
  try {
    localStorage.setItem(storageKey(userId), JSON.stringify(next));
  } catch {
    // Storage full or unavailable: the change stays visible for this page load.
  }
  listeners.get(userId)?.forEach((listener) => listener());
}

const byTime = (a: ChatMessage, b: ChatMessage) => a.at - b.at;

export function addMessage(userId: string, message: ChatMessage): void {
  const current = getHistory(userId);
  // The SDK delivers at least once, so repeats are expected.
  if (current.messages.some((m) => m.id === message.id && m.direction === message.direction)) {
    return;
  }

  commit(userId, {
    ...current,
    messages: [...current.messages, message].sort(byTime)
  });
}

// `patch.id` may rename a message (a pending send takes its real id on success).
export function updateMessage(
  userId: string,
  id: string,
  patch: Partial<ChatMessage>
): void {
  const current = getHistory(userId);
  commit(userId, {
    ...current,
    messages: current.messages
      .map((m) => (m.id === id && m.direction === "out" ? { ...m, ...patch } : m))
      .sort(byTime)
  });
}

export function removeMessage(userId: string, id: string): void {
  const current = getHistory(userId);
  commit(userId, { ...current, messages: current.messages.filter((m) => m.id !== id) });
}

export function markRead(userId: string, peer: string): void {
  const current = getHistory(userId);
  const unread = current.messages.some(
    (m) => m.peer === peer && m.direction === "in" && (m.receivedAt ?? 0) > (current.lastRead[peer] ?? 0)
  );
  if (!unread) return;

  commit(userId, { ...current, lastRead: { ...current.lastRead, [peer]: Date.now() } });
}

export function clearConversation(userId: string, peer: string): void {
  const current = getHistory(userId);
  const { [peer]: _removed, ...lastRead } = current.lastRead;
  commit(userId, {
    messages: current.messages.filter((m) => m.peer !== peer),
    lastRead
  });
}

export function subscribeHistory(userId: string, listener: () => void): () => void {
  let set = listeners.get(userId);
  if (!set) {
    set = new Set();
    listeners.set(userId, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
  };
}

export interface ConversationSummary {
  peer: string;
  last: ChatMessage;
  unread: number;
}

// Newest conversation first.
export function summarise(state: HistoryState): ConversationSummary[] {
  const byPeer = new Map<string, ConversationSummary>();

  for (const message of state.messages) {
    const entry = byPeer.get(message.peer) ?? { peer: message.peer, last: message, unread: 0 };
    entry.last = message;
    if (message.direction === "in" && (message.receivedAt ?? 0) > (state.lastRead[message.peer] ?? 0)) {
      entry.unread += 1;
    }
    byPeer.set(message.peer, entry);
  }

  return [...byPeer.values()].sort((a, b) => b.last.at - a.last.at);
}
