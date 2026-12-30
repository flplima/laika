/**
 * Reading the app actor's snapshot as the chat's state: `toChatModel` gives
 * exactly the `ChatModel` (= the view's `Model`) a renderer draws. Pure.
 */

import type {
  ChatModel,
  ConnectionStateValue,
} from "../services/chat-data.schema";
import type { Context } from "./app.types";

/** The parts of an actor snapshot the selectors read. */
export interface AppSnapshotLike {
  readonly value: unknown;
  readonly context: Context;
}

/** The machine's state value as the view's `ConnectionState`. */
export const connectionOf = (value: unknown): ConnectionStateValue => {
  const top =
    typeof value === "string"
      ? value
      : value !== null && typeof value === "object"
        ? Object.keys(value)[0]
        : undefined;
  const online =
    top === "online" && value !== null && typeof value === "object"
      ? (value as { readonly online: unknown }).online
      : undefined;
  switch (top) {
    case "connectingToLocalDatabase":
      return { _tag: "ConnectingToLocalDatabase" };
    case "online":
      return online === "connectingToServer"
        ? { _tag: "ConnectingToServer" }
        : { _tag: "Connected" };
    case "resettingDatabase":
      return { _tag: "ResettingDatabase" };
    case "disconnected":
    case "backgrounded":
      return { _tag: "Disconnected" };
    default:
      throw new Error(`Unknown app machine state ${JSON.stringify(value)}`);
  }
};

/**
 * The snapshot as a `ChatModel`. Optional fields that were never set (or were
 * cleared by a reset) are left out, as the view's `Model` leaves them out.
 */
export const toChatModel = (snapshot: AppSnapshotLike): ChatModel => {
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(snapshot.context)) {
    if (value !== undefined) fields[key] = value;
  }
  return {
    ...(fields as unknown as Context),
    connection: connectionOf(snapshot.value),
  };
};
