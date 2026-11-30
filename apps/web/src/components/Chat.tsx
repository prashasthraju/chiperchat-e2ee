import { useEffect, useState, useSyncExternalStore, type FormEvent } from "react";
import { ContactIdentityChangedError, RelayHttpError, type CipherChat } from "@cipherchat/crypto";
import { ApiError, lookupUser } from "../lib/api";
import {
  addMessage,
  clearConversation,
  getHistory,
  markRead,
  subscribeHistory,
  summarise,
  updateMessage,
  type ChatMessage
} from "../lib/history";
import {
  dismissProblem,
  getProblems,
  reportProblem,
  resolveProblem,
  subscribeProblems,
  type Problem
} from "../lib/problems";
import type { Session } from "../lib/session";
import { ConversationList } from "./ConversationList";
import { Thread } from "./Thread";

interface Props {
  session: Session;
  chat: CipherChat;
  onSignOut: () => void;
}

type Connection = "stopped" | "connecting" | "connected" | "reconnecting";

const USERNAME = /^[a-z0-9_]{3,32}$/;
const TITLE = "CipherChat";

function describe(error: unknown): string {
  if (error instanceof ContactIdentityChangedError) {
    return "Their keys changed. Trust the new keys, then retry.";
  }
  if (error instanceof RelayHttpError && error.status === 404) {
    return "They haven't set up encrypted chat yet.";
  }
  return error instanceof Error ? error.message : "Not sent";
}

export function Chat({ session, chat, onSignOut }: Props) {
  const me = session.user.id;
  const history = useSyncExternalStore(
    (listener) => subscribeHistory(me, listener),
    () => getHistory(me)
  );
  const problems = useSyncExternalStore(
    (listener) => subscribeProblems(me, listener),
    () => getProblems(me)
  );

  const [active, setActive] = useState<string>();
  const [newPeer, setNewPeer] = useState("");
  const [lookupError, setLookupError] = useState<string>();
  const [looking, setLooking] = useState(false);
  const [connection, setConnection] = useState<Connection>("connecting");

  useEffect(
    () => chat.onConnectionState((state) => setConnection(state.state)),
    [chat]
  );

  const conversations = summarise(history);
  const unreadTotal = conversations.reduce((sum, c) => sum + c.unread, 0);

  // Unread count in the tab title, so a message is noticed from another tab.
  useEffect(() => {
    document.title = unreadTotal > 0 ? `(${unreadTotal}) ${TITLE}` : TITLE;
    return () => {
      document.title = TITLE;
    };
  }, [unreadTotal]);

  // Nothing open yet: show whoever wrote to us instead of an empty pane.
  useEffect(() => {
    if (active) return;
    const firstUnread = conversations.find((c) => c.unread > 0);
    if (firstUnread) setActive(firstUnread.peer);
  }, [active, conversations]);

  // A conversation counts as read while it is open and the tab is visible.
  useEffect(() => {
    if (!active) return;
    const mark = () => {
      if (document.visibilityState === "visible") markRead(me, active);
    };
    mark();
    document.addEventListener("visibilitychange", mark);
    return () => document.removeEventListener("visibilitychange", mark);
  }, [active, me, history]);

  async function startConversation(event: FormEvent) {
    event.preventDefault();
    const peer = newPeer.trim().toLowerCase();
    if (!USERNAME.test(peer)) return setLookupError("Usernames are 3-32 letters, digits or underscores");
    if (peer === me) return setLookupError("You can't message yourself");

    setLooking(true);
    setLookupError(undefined);
    try {
      const found = await lookupUser(session.token, peer);
      if (!found.ready) {
        setLookupError(`${peer} hasn't signed in yet. They need to log in once before they can receive messages.`);
        return;
      }
      setActive(peer);
      setNewPeer("");
    } catch (caught) {
      setLookupError(
        caught instanceof ApiError && caught.status === 404
          ? `No user named ${peer}`
          : caught instanceof Error ? caught.message : "Lookup failed"
      );
    } finally {
      setLooking(false);
    }
  }

  async function deliver(peer: string, text: string, retryId?: string) {
    const localId = retryId ?? crypto.randomUUID();
    if (retryId) {
      updateMessage(me, retryId, { status: "sending", error: undefined, at: Date.now() });
    } else {
      addMessage(me, { id: localId, peer, direction: "out", text, at: Date.now(), status: "sending" });
    }

    try {
      const sent = await chat.send(peer, text);
      updateMessage(me, localId, { id: sent.id, at: sent.sentAt, status: "sent", error: undefined });
    } catch (error) {
      if (error instanceof ContactIdentityChangedError) {
        reportProblem(me, {
          peer,
          kind: "identity-changed",
          message: `${peer}'s security keys changed, so your message wasn't sent.`
        });
      }
      updateMessage(me, localId, { status: "failed", error: describe(error) });
    }
  }

  async function trust(problem: Problem) {
    await chat.acceptIdentityChange(problem.peer);
    resolveProblem(me, problem.id);
  }

  const thread: ChatMessage[] = history.messages.filter((m) => m.peer === active);
  const activeProblems = problems.filter((p) => p.peer === active);

  return (
    <div className={`chat${active ? " has-active" : ""}`}>
      <aside className="sidebar">
        <header>
          <strong>{me}</strong>
          <span className={`dot ${connection}`} title={connection} />
        </header>

        <form onSubmit={startConversation} className="new-chat">
          <input
            value={newPeer}
            onChange={(event) => setNewPeer(event.target.value)}
            placeholder="Message a username…"
            aria-label="Start a conversation with a username"
            autoCapitalize="none"
          />
          <button type="submit" disabled={looking}>Chat</button>
        </form>
        {lookupError && <p className="error" role="alert">{lookupError}</p>}

        <ConversationList
          conversations={conversations}
          active={active}
          onSelect={(peer) => {
            setActive(peer);
            setLookupError(undefined);
          }}
        />

        <footer>
          <small className="muted">Device {chat.deviceId} · PQXDH + Double Ratchet</small>
          <button className="link" onClick={onSignOut}>Sign out</button>
        </footer>
      </aside>

      {connection === "reconnecting" && (
        <div className="banner warn connection" role="status">
          Connection lost. Reconnecting… Messages you receive will arrive once it's back.
        </div>
      )}

      {active ? (
        <Thread
          key={active}
          peer={active}
          messages={thread}
          problems={activeProblems}
          onSend={(text) => void deliver(active, text)}
          onRetry={(message) => void deliver(active, message.text, message.id)}
          onTrust={trust}
          onDismiss={(problem) => dismissProblem(me, problem.id)}
          onDelete={() => {
            clearConversation(me, active);
            setActive(undefined);
          }}
          onBack={() => setActive(undefined)}
        />
      ) : (
        <section className="thread">
          <div className="empty">
            <p>Pick a conversation or message a username to start.</p>
          </div>
        </section>
      )}
    </div>
  );
}
