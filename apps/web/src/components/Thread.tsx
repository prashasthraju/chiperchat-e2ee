import { useEffect, useRef, useState, type FormEvent } from "react";
import type { ChatMessage } from "../lib/history";
import type { Problem } from "../lib/problems";

interface Props {
  peer: string;
  messages: ChatMessage[];
  problems: Problem[];
  onSend: (text: string) => void;
  onRetry: (message: ChatMessage) => void;
  onTrust: (problem: Problem) => Promise<void>;
  onDismiss: (problem: Problem) => void;
  onDelete: () => void;
  onBack: () => void;
}

const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

function dayLabel(at: number): string {
  const date = new Date(at);
  const today = new Date();
  const yesterday = new Date(today.getTime() - 86_400_000);
  if (date.toDateString() === today.toDateString()) return "Today";
  if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
  return date.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
}

function Banner({
  problem,
  onTrust,
  onDismiss
}: {
  problem: Problem;
  onTrust: (problem: Problem) => Promise<void>;
  onDismiss: (problem: Problem) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();

  async function trust() {
    setBusy(true);
    setFailure(undefined);
    try {
      await onTrust(problem);
    } catch (caught) {
      setFailure(caught instanceof Error ? caught.message : "Couldn't trust the new keys");
    } finally {
      setBusy(false);
    }
  }

  if (problem.resolved) {
    return (
      <div className="banner info" role="status">
        <span>
          You now trust {problem.peer}'s new keys. Anything they sent while blocked was not
          delivered, so ask them to resend it.
        </span>
        <button className="link" onClick={() => onDismiss(problem)}>Dismiss</button>
      </div>
    );
  }

  return (
    <div className="banner warn" role="alert">
      <span>
        {problem.message}
        {problem.kind === "identity-changed"
          ? " This usually means they reinstalled or reset their keys. If you didn't expect it, confirm with them another way before trusting."
          : " Ask them to send it again."}
        {failure && <strong className="error"> {failure}</strong>}
      </span>
      <span className="banner-actions">
        {problem.kind === "identity-changed" && (
          <button onClick={trust} disabled={busy}>Trust new keys</button>
        )}
        <button className="link" onClick={() => onDismiss(problem)}>Dismiss</button>
      </span>
    </div>
  );
}

export function Thread({ peer, messages, problems, onSend, onRetry, onTrust, onDismiss, onDelete, onBack }: Props) {
  const [draft, setDraft] = useState("");
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [messages.length, peer, problems.length]);

  function submit(event: FormEvent) {
    event.preventDefault();
    const text = draft.trim();
    if (!text) return;
    onSend(text);
    setDraft("");
  }

  return (
    <section className="thread">
      <header>
        <button className="link back" onClick={onBack} aria-label="Back to conversations">← Back</button>
        <span className="thread-title">
          <strong>{peer}</strong>
          <small className="muted">end-to-end encrypted</small>
        </span>
        <button
          className="link"
          onClick={() => {
            if (window.confirm(`Delete this conversation with ${peer} from this browser?`)) onDelete();
          }}
        >
          Delete
        </button>
      </header>

      {problems.map((problem) => (
        <Banner key={problem.id} problem={problem} onTrust={onTrust} onDismiss={onDismiss} />
      ))}

      <div className="messages">
        {messages.length === 0 && <p className="muted empty-thread">No messages yet. Say hello.</p>}
        {messages.map((message, index) => {
          const previous = messages[index - 1];
          const separator =
            !previous || new Date(previous.at).toDateString() !== new Date(message.at).toDateString();

          return (
            <div key={`${message.direction}-${message.id}`} className="entry">
              {separator && <div className="day">{dayLabel(message.at)}</div>}
              <div className={`bubble ${message.direction}${message.status === "failed" ? " failed" : ""}`}>
                {message.text}
              </div>
              <div className={`meta ${message.direction}`}>
                <time>{clock(message.at)}</time>
                {message.status === "sending" && <span>Sending…</span>}
                {message.status === "failed" && (
                  <>
                    <span className="error">{message.error ?? "Not sent"}</span>
                    <button className="link" onClick={() => onRetry(message)}>Retry</button>
                  </>
                )}
              </div>
            </div>
          );
        })}
        <div ref={endRef} />
      </div>

      <form onSubmit={submit} className="composer">
        <input
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="Write a message"
          aria-label="Message"
          autoFocus
        />
        <button type="submit" disabled={!draft.trim()}>Send</button>
      </form>
    </section>
  );
}
