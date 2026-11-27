import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { getVizIndexHandler } from "./viz";

describe("viz GET / index handler", () => {
  it("serves self-contained HTML with @xyflow/react and live Event Log", async () => {
    const response = await Effect.runPromise(getVizIndexHandler);
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toMatch(/text\/html/);
    if (response.body._tag !== "Uint8Array") {
      throw new Error(`Expected Uint8Array body, got ${response.body._tag}`);
    }
    const html = new TextDecoder().decode(response.body.body);
    expect(html).toContain("@xyflow/react");
    expect(html).toContain("/api/viz/graph");
    expect(html).toContain("/api/viz/stream");
    expect(html).toContain("Event Log");
  });
});
