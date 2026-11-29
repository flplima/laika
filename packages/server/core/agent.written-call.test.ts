import { describe, expect, it } from "vitest";
import { writtenToolCall } from "./agent.written-call";

const TOOLS = ["schedule_followup", "notify_user", "tmuxy__read_pane", "list_followups"];

describe("writtenToolCall", () => {
  it.each([
    ["the old replay form", "[called schedule_followup{in:5m,message:Check pane}]\n\nI'll check at 13:33."],
    ["the old replay form, any name", "[called something_else({})]"],
    ["a call with parentheses", 'schedule_followup(in="5m", message="check")'],
    ["a call with braces", "notify_user{text: the build is green}"],
    ["a call with a space before (", "tmuxy__read_pane ({machine: box-1})"],
    ["a namespaced call", "print(default_api.schedule_followup(in='5m'))"],
    ["a call in a code fence", "```tool_code\nlist_followups()\n```"],
    ["a call after prose", "Sure.\nschedule_followup(in=\"5m\")\nDone."],
  ])("flags %s", (_label, text) => {
    expect(writtenToolCall(text, TOOLS)).toBe(true);
  });

  it.each([
    ["empty text", ""],
    ["plain prose", "The build is green; I'll check again at 23:29."],
    ["prose that names a tool", "I used notify_user to tell you, and schedule_followup set a check."],
    ["a tool in backticks", "I scheduled it with `schedule_followup` for 23:29."],
    ["an unknown function", "Try print(x) or len(y)."],
    ["a longer identifier", "my_notify_user(x) is not ours"],
    ["a bracket note", "[this run failed: provider down]"],
  ])("does not flag %s", (_label, text) => {
    expect(writtenToolCall(text, TOOLS)).toBe(false);
  });

  it("knows only the tools it is given", () => {
    expect(writtenToolCall("notify_user(text='x')", [])).toBe(false);
    expect(writtenToolCall(undefined, TOOLS)).toBe(false);
  });
});
