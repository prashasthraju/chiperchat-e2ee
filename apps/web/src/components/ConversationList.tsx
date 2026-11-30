import type { ConversationSummary } from "../lib/history";

interface Props {
  conversations: ConversationSummary[];
  active: string | undefined;
  onSelect: (peer: string) => void;
}

function shortTime(at: number): string {
  const date = new Date(at);
  const sameDay = date.toDateString() === new Date().toDateString();
  return sameDay
    ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleDateString([], { month: "short", day: "numeric" });
}

export function ConversationList({ conversations, active, onSelect }: Props) {
  if (conversations.length === 0) {
    return <p className="muted empty-list">No conversations yet. Message a username to start one.</p>;
  }

  return (
    <ul className="conversations">
      {conversations.map(({ peer, last, unread }) => (
        <li key={peer}>
          <button
            className={`peer${peer === active ? " active" : ""}${unread > 0 ? " unread" : ""}`}
            onClick={() => onSelect(peer)}
          >
            <span className="peer-top">
              <span className="peer-name">{peer}</span>
              <time className="muted">{shortTime(last.at)}</time>
            </span>
            <span className="peer-bottom">
              <span className="preview muted">
                {last.direction === "out" ? "You: " : ""}
                {last.text}
              </span>
              {unread > 0 && <span className="badge" aria-label={`${unread} unread`}>{unread}</span>}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}
