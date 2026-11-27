import { describe, expect, it } from "vitest";
import {
  fromGeminiAnswer,
  renderState,
  toGeminiQuestion,
} from "./decision-model.gemini";

describe("Gemini Decision adapter", () => {
  it("renders a named state as labelled sections, in order", () => {
    expect(
      renderState({ user_message: "and tomorrow?", conversation: ["hi"] }),
    ).toBe('user_message:\nand tomorrow?\n\nconversation:\n[\n  "hi"\n]');
  });

  it("passes a string state through", () => {
    expect(renderState("plain")).toBe("plain");
  });

  it("maps noul criteria to true_description / false_description", () => {
    expect(
      toGeminiQuestion({
        type: "noul",
        instructions: "Is it durable?",
        criteria: { true: "a lasting fact", false: "small talk" },
      }),
    ).toEqual({
      type: "noul",
      instructions: "Is it durable?",
      criteria: {
        true_description: "a lasting fact",
        false_description: "small talk",
      },
    });
  });

  it("passes choice and score criteria through", () => {
    expect(
      toGeminiQuestion({
        type: "choice",
        instructions: "Which?",
        criteria: { a: "first", none: "" },
      }),
    ).toEqual({
      type: "choice",
      instructions: "Which?",
      criteria: { a: "first", none: "" },
    });
    expect(
      toGeminiQuestion({
        type: "score",
        instructions: "How bad?",
        criteria: ["low", "high"],
      }),
    ).toEqual({ type: "score", instructions: "How bad?", criteria: ["low", "high"] });
  });

  it("reads the documented answer shapes", () => {
    expect(
      fromGeminiAnswer({ type: "noul", noul: 0.94, confidence: 0.94 }),
    ).toEqual({ type: "noul", noul: 0.94 });
    expect(
      fromGeminiAnswer({
        type: "choice",
        choice: "billing",
        probabilities: { billing: 0.99, other: 0.01 },
        confidence: 0.99,
      }),
    ).toEqual({
      type: "choice",
      choice: "billing",
      probabilities: { billing: 0.99, other: 0.01 },
      confidence: 0.99,
    });
    expect(
      fromGeminiAnswer({
        type: "score",
        score: 1.12,
        probabilities: { "0": 0.03, "1": 0.83, "2": 0.15 },
        confidence: 0.83,
      }),
    ).toMatchObject({ type: "score", score: 1.12, confidence: 0.83 });
  });

  it("drops an answer it cannot read", () => {
    expect(
      fromGeminiAnswer({ type: "choice" } as unknown as Parameters<
        typeof fromGeminiAnswer
      >[0]),
    ).toBeNull();
  });
});
