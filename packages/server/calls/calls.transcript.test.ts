import type { CallSpeaker } from "@laika/shared/call";
import { addFragment, closeTurn, EMPTY_TRANSCRIPT, type TranscriptStep } from "./calls.transcript";

const say = (from: TranscriptStep, speaker: CallSpeaker, text: string, atSec: number) =>
  addFragment(from.transcript, { speaker, text, atSec });
const none: TranscriptStep = { transcript: EMPTY_TRANSCRIPT, shown: [] };

describe("calls.transcript", () => {
  it("merges fragments into one turn, dated by its first", () => {
    const a = say(none, "user", " Hel", 3);
    const b = say(a, "user", "lo  there", 4);
    expect(b.shown).toEqual([{ speaker: "user", text: "Hello there", atSec: 3, final: false }]);
    const done = closeTurn(b.transcript);
    expect(done.shown).toEqual([{ speaker: "user", text: "Hello there", atSec: 3, final: true }]);
    expect(done.transcript).toEqual({
      turns: [{ speaker: "user", text: "Hello there", atSec: 3 }],
      open: null,
    });
  });

  it("completes a turn when the other speaker talks", () => {
    const b = say(say(none, "user", "Hi", 1), "assistant", "Hey", 2);
    expect(b.shown.map((t) => [t.speaker, t.final])).toEqual([["user", true], ["assistant", false]]);
    expect(closeTurn(b.transcript).transcript.turns.map((t) => t.text)).toEqual(["Hi", "Hey"]);
  });

  it("closes only the speaker asked for, and keeps no blank turn", () => {
    const a = say(none, "assistant", "Hey", 1);
    expect(closeTurn(a.transcript, "user")).toEqual({ transcript: a.transcript, shown: [] });
    const blank = say(none, "user", "  ", 1);
    expect(blank.shown).toEqual([]);
    expect(closeTurn(blank.transcript)).toEqual({ transcript: EMPTY_TRANSCRIPT, shown: [] });
    expect(closeTurn(EMPTY_TRANSCRIPT).shown).toEqual([]);
  });
});
