/**
 * What a message says about the card it is drawn as, when its prompt leaves
 * the message field alone (`MessagePrompt.capturesComposer: false`): a
 * title, an icon and a body of parts. It travels in the message's metadata
 * as `card`, so the server (or a plugin) describes a card and every client
 * draws it with the one card view: no client code per kind of card.
 *
 * The message's `content` stays the readable fallback: a client that knows
 * no cards, a notification and the Watch show it.
 *
 * Pure: no I/O, runs on the server and in every client.
 */

/** A card's colour: its edge and its icon. */
export type MessageCardTone = "neutral" | "info" | "success" | "warning" | "danger";

/**
 * One part of a card's body. A reader draws the kinds it knows and skips any
 * other, so a newer server can send a part an older app has not learned.
 */
export type MessageCardPart =
  | { readonly kind: "text"; readonly markdown: string }
  | {
      readonly kind: "code";
      readonly text: string;
      readonly language?: string;
      /** Clip it to this many lines. */
      readonly maxLines?: number;
    }
  /** A unified diff. */
  | { readonly kind: "diff"; readonly text: string }
  | {
      readonly kind: "keyValue";
      readonly rows: ReadonlyArray<{ readonly key: string; readonly value: string }>;
    };

export interface MessageCard {
  /** The card's title; without one a client names it after the prompt's kind. */
  readonly title?: string;
  /** An emoji or a short glyph. */
  readonly icon?: string;
  readonly subtitle?: string;
  /** While the prompt is open; a client picks its own once it is answered. */
  readonly tone?: MessageCardTone;
  /**
   * The body. Empty or absent: the message's `content`, as markdown. Text
   * that must be shown as it is (a tool's arguments) goes in `keyValue` or
   * `code`, never in `text`: markdown in it would be drawn.
   */
  readonly body?: ReadonlyArray<MessageCardPart>;
}

const TONES: ReadonlyArray<string> = ["neutral", "info", "success", "warning", "danger"];

const isString = (v: unknown): v is string => typeof v === "string";
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** One part, checked field by field; null for a kind or a shape not known here. */
const asPart = (value: unknown): MessageCardPart | null => {
  if (!isObject(value)) return null;
  switch (value.kind) {
    case "text":
      return isString(value.markdown) ? { kind: "text", markdown: value.markdown } : null;
    case "code":
      return isString(value.text)
        ? {
            kind: "code",
            text: value.text,
            ...(isString(value.language) ? { language: value.language } : {}),
            ...(typeof value.maxLines === "number" && value.maxLines > 0
              ? { maxLines: Math.floor(value.maxLines) }
              : {}),
          }
        : null;
    case "diff":
      return isString(value.text) ? { kind: "diff", text: value.text } : null;
    case "keyValue": {
      if (!Array.isArray(value.rows)) return null;
      const rows = value.rows.flatMap((row) =>
        isObject(row) && isString(row.key) && isString(row.value)
          ? [{ key: row.key, value: row.value }]
          : [],
      );
      return { kind: "keyValue", rows };
    }
    default:
      return null;
  }
};

/**
 * The card in a message's metadata (`metadata.card`, as on the wire or
 * parsed), or null when it has none. Tolerant: a field of the wrong type is
 * left out, a part of an unknown kind is skipped.
 */
export const messageCardOf = (metadata: unknown): MessageCard | null => {
  if (!isObject(metadata) || !isObject(metadata.card)) return null;
  const card = metadata.card;
  const body = Array.isArray(card.body)
    ? card.body.flatMap((part) => {
        const known = asPart(part);
        return known ? [known] : [];
      })
    : [];
  return {
    ...(isString(card.title) && card.title ? { title: card.title } : {}),
    ...(isString(card.icon) && card.icon ? { icon: card.icon } : {}),
    ...(isString(card.subtitle) && card.subtitle ? { subtitle: card.subtitle } : {}),
    ...(isString(card.tone) && TONES.includes(card.tone)
      ? { tone: card.tone as MessageCardTone }
      : {}),
    ...(body.length > 0 ? { body } : {}),
  };
};
