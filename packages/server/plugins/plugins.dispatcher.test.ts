import { describe, expect, it } from "vitest";
import { callInvitePrompt, questionPrompt } from "@laika/shared/message.prompt";
import type { OpenQuestion } from "../gate/gate.types";
import { cancelledByFailureOf } from "./plugins.dispatcher";

const q = (id: string, askedBy: string | undefined, prompt = questionPrompt(["Yes", "No"])): OpenQuestion => ({
  id,
  actions: prompt.buttons.map((b) => b.label),
  deadline: 0,
  prompt,
  ...(askedBy ? { askedBy } : {}),
});

describe("a failing handler's questions", () => {
  it("cancels only the questions its own plugin asked, not the newest one whoever asked", () => {
    // Newest first, as the gate lists them.
    const open = [q("other-newest", "weather"), q("mine-1", "timer"), q("mine-2", "timer"), q("nobody", undefined)];
    expect(cancelledByFailureOf(open, "timer").map((x) => x.id)).toEqual(["mine-1", "mine-2"]);
    expect(cancelledByFailureOf(open, "notes")).toEqual([]);
  });

  it("leaves a prompt that is not cancelledByHandlerFailure open (an invitation to a call)", () => {
    const invite = callInvitePrompt({ mode: "timer__t", title: "T", answer: "Answer", snooze: null, decline: "No" });
    expect(cancelledByFailureOf([q("invite", "timer", invite)], "timer")).toEqual([]);
  });
});
