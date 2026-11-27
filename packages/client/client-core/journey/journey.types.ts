/**
 * Types for statecharts/chat-journey.machine.json, the chat journey TEST model.
 * Its events are things a person does or the world does to them; none carries a
 * payload. The model has no context: everything it knows is its state.
 */

/** The model holds no data; its state is the whole story. */
export type Context = Record<string, never>;

type Bare<T extends string> = { readonly type: T };

export interface Events {
  /** The assistant asks a question with action buttons. */
  ASSISTANT_ASKS: Bare<"ASSISTANT_ASKS">;
  /** You tap one of the buttons. */
  USER_TAPS_OPTION: Bare<"USER_TAPS_OPTION">;
  /** You dismiss the question with ✕. */
  USER_DISMISSES: Bare<"USER_DISMISSES">;
  /** Nobody answered in time; the server answers "no response". */
  QUESTION_TIMES_OUT: Bare<"QUESTION_TIMES_OUT">;
  /** The connection to the server drops. */
  CONNECTION_DROPS: Bare<"CONNECTION_DROPS">;
  /** The network is back and the client reconnects. */
  RECONNECTS: Bare<"RECONNECTS">;
}
