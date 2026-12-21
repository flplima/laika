import type { CallSpeaker } from "@laika/shared/call";

/**
 * The transcript of a live call, pure. A voice model sends speech as text
 * fragments, in both directions; this merges them into turns. Each function
 * returns the new transcript and the turns to show: one growing
 * (`final: false`) or just completed (`final: true`).
 */
export interface CallTurn {
  readonly speaker: CallSpeaker;
  readonly text: string;
  /** When the turn began, seconds into the call. */
  readonly atSec: number;
}

export interface CallTranscript {
  readonly turns: ReadonlyArray<CallTurn>;
  /** The turn being spoken; its text is raw, as the fragments came. */
  readonly open: CallTurn | null;
}

export interface TranscriptStep {
  readonly transcript: CallTranscript;
  readonly shown: ReadonlyArray<CallTurn & { readonly final: boolean }>;
}

export const EMPTY_TRANSCRIPT: CallTranscript = { turns: [], open: null };

const tidy = (turn: CallTurn): CallTurn => ({
  ...turn,
  text: turn.text.replace(/\s+/g, " ").trim(),
});

/** Complete the open turn; only if it is `speaker`'s, when one is given. */
export const closeTurn = (
  transcript: CallTranscript,
  speaker?: CallSpeaker,
): TranscriptStep => {
  const { open } = transcript;
  if (!open || (speaker && open.speaker !== speaker)) return { transcript, shown: [] };
  const turn = tidy(open);
  if (!turn.text) return { transcript: { ...transcript, open: null }, shown: [] };
  return {
    transcript: { turns: [...transcript.turns, turn], open: null },
    shown: [{ ...turn, final: true }],
  };
};

/** Add a fragment. The other speaker's open turn is complete once this one talks. */
export const addFragment = (
  transcript: CallTranscript,
  fragment: CallTurn,
): TranscriptStep => {
  const closed =
    transcript.open && transcript.open.speaker !== fragment.speaker
      ? closeTurn(transcript)
      : { transcript, shown: [] };
  const open = closed.transcript.open
    ? { ...closed.transcript.open, text: closed.transcript.open.text + fragment.text }
    : fragment;
  const growing = tidy(open);
  return {
    transcript: { ...closed.transcript, open },
    shown: growing.text ? [...closed.shown, { ...growing, final: false }] : closed.shown,
  };
};
