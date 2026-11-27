export type MessageRole = "user" | "assistant" | "system";

export type MessageType =
  | "text"
  | "image"
  | "file"
  | "markdown"
  | "countdown"
  | "confirm"
  // A secret the user submitted (e.g. a pasted OAuth code). Its real content is
  // never persisted — only "******" is stored in the event log and messages
  // (client + server); the real value reaches the skill via the SecretInbox.
  | "secret";

/**
 * Plain payload shape carried in `MessageCreatedEvent.data`. The owning
 * event's UUIDv7 `id` IS the message id — there's no separate numeric pk.
 */
export interface MessageData {
  content: string;
  role: MessageRole;
  type?: MessageType;
  metadata?: Record<string, unknown> | null;
  /**
   * Action buttons rendered under an assistant message. Each entry is the
   * button label, which doubles as the text submitted when pressed. While an
   * assistant message carries unanswered actions, the server routes the next
   * user message straight to button-matching (no skill/classifier).
   */
  actions?: string[];
}

/**
 * Projected read-model row stored in `storage/messages.sqlite`. Derived from
 * `MessageCreatedEvent`s by the messages projection.
 */
export interface ProjectedMessage {
  id: string; // event id (UUIDv7)
  content: string;
  role: MessageRole;
  type: MessageType;
  metadata: Record<string, unknown> | null;
  createdAt: string; // ISO timestamp from event.timestamp
  causationId: string | null;
  /** Button labels offered with this (assistant) message, or null if none. */
  actions: string[] | null;
  /** Whether the buttons have been answered (a selection was recorded). */
  answered: boolean;
  /** The matched button label once answered; null for unanswered or 'unknown'. */
  selectedAction: string | null;
}

/**
 * Minimal helper around `MessageData` for ergonomic construction.
 * Skills typically work with `ProjectedMessage` (history) or `MessageData`
 * (event payload). This class exists for places that still want method
 * niceties around the payload.
 */
export class Message implements MessageData {
  content: string;
  role: MessageRole;
  type: MessageType;
  metadata: Record<string, unknown> | null;

  constructor(data: MessageData) {
    this.content = data.content;
    this.role = data.role;
    this.type = data.type ?? "text";
    this.metadata = data.metadata ?? null;
  }

  toJSON(): MessageData {
    return {
      content: this.content,
      role: this.role,
      type: this.type,
      metadata: this.metadata,
    };
  }

  static fromJSON(data: MessageData): Message {
    return new Message(data);
  }
}
