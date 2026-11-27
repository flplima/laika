/**
 * Attachments ride on a {@link MessageCreatedEvent} via its `attachments` field.
 *
 * The set is a discriminated union keyed by `kind` so it stays open-ended —
 * adding a new attachment kind in the future is just a new variant here, with
 * no change to the transport or the event shape.
 *
 * Images and markdown documents are uploaded to the server and stored under
 * `storage/assets`; only their `url` (served by `GET /api/assets/:filename`)
 * and lightweight metadata travel on the wire and into the client's local DB —
 * the full bytes are fetched on demand, never persisted client-side. URL
 * attachments carry only fetched link metadata (Open Graph et al.).
 */

export type ImageAttachment = {
  kind: "image";
  /** Server asset URL, e.g. `/api/assets/<filename>`. */
  url: string;
  /** Original filename, for display and download. */
  filename: string;
  mimeType: string;
  width?: number;
  height?: number;
};

export type MarkdownAttachment = {
  kind: "markdown";
  /** Server asset URL, e.g. `/api/assets/<filename>`. */
  url: string;
  filename: string;
  mimeType: string;
  /**
   * First slice of the document's text, used as the secondary label on the
   * collapsed document button (the full body is fetched from `url` on open).
   */
  preview: string;
};

export type AudioAttachment = {
  kind: "audio";
  /** Server asset URL, e.g. `/api/assets/<filename>`. */
  url: string;
  filename: string;
  mimeType: string;
  /** Recording length, when the client measured it. */
  durationMs?: number;
  /** Server-side transcription of the recording (what the user said). */
  transcript?: string;
};

export type UrlAttachment = {
  kind: "url";
  /** The external URL the rich link points to (opens in a new browser tab). */
  url: string;
  title?: string;
  description?: string;
  /** `og:image` URL, if the page advertised one. */
  image?: string;
  siteName?: string;
};

export type Attachment =
  | ImageAttachment
  | MarkdownAttachment
  | AudioAttachment
  | UrlAttachment;

export type AttachmentKind = Attachment["kind"];
