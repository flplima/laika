import { describe, it, expect } from "vitest";
import { geminiParameters } from "./language-model.gemini";

describe("a tool schema sent to Gemini", () => {
  it("loses the JSON-Schema-only keywords, at any depth, and keeps the rest", () => {
    const out = geminiParameters({
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      properties: {
        labels: {
          type: "object",
          description: "Label name to colour",
          propertyNames: { pattern: "^[a-z]+$" },
          additionalProperties: { type: "string" },
        },
        kind: { const: "task" },
      },
      required: ["kind"],
    });
    expect(out).toEqual({
      type: "object",
      properties: {
        labels: { type: "object", description: "Label name to colour" },
        kind: { type: "string", enum: ["task"] },
      },
      required: ["kind"],
    });
  });

  it("keeps a parameter that is itself named like a keyword", () => {
    const out = geminiParameters({
      type: "object",
      properties: { propertyNames: { type: "string" } },
    });
    expect(out).toEqual({
      type: "object",
      properties: { propertyNames: { type: "string" } },
    });
  });
});
