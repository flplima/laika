import { describe, expect, it } from "vitest";
import { mcpToolPolicy } from "./plugin-tool.binding";

const spec = (name: string, readOnly = false, destructive = false) => ({
  name,
  readOnly,
  destructive,
});

describe("an MCP tool's policy", () => {
  it("a tool the server marks read-only is free; any other gets the default", () => {
    expect(mcpToolPolicy(spec("find-tasks", true), undefined)).toEqual({ readOnly: true });
    expect(mcpToolPolicy(spec("add-tasks"), undefined)).toEqual({});
  });

  it("the plugin's word wins over the server's hint, and sees the hints", () => {
    const policy = (
      tool: string,
      hints: { readonly readOnly: boolean; readonly destructive: boolean },
    ) =>
      tool.startsWith("delete") || hints.destructive
        ? ("ask" as const)
        : tool === "search"
          ? ("never" as const)
          : undefined;
    expect(mcpToolPolicy(spec("delete-object", true), policy)).toEqual({ policy: "ask" });
    expect(mcpToolPolicy(spec("wipe", false, true), policy)).toEqual({ policy: "ask" });
    expect(mcpToolPolicy(spec("search", true), policy)).toEqual({ policy: "never" });
    expect(mcpToolPolicy(spec("find-tasks", true), policy)).toEqual({ readOnly: true });
    expect(mcpToolPolicy(spec("add-tasks"), policy)).toEqual({});
  });
});
