import { parseCallClientFrame } from "@laika/shared/call";
import { callOriginAllowed } from "../http/routes/call";

describe("parseCallClientFrame", () => {
  it.each([
    { type: "start", mode: "call__talk" },
    { type: "resume", callId: "a", token: "b" },
    { type: "mute", muted: true },
    { type: "extend" },
    { type: "end" },
  ])("takes %o", (frame) => {
    expect(parseCallClientFrame(JSON.stringify(frame))).toEqual(frame);
  });
  it.each([
    "", "nope", "null", "3", "[]", "{}",
    '{"type":"other"}', '{"type":"start"}', '{"type":"start","mode":1}',
    '{"type":"resume","callId":"a"}', '{"type":"mute"}', '{"type":"mute","muted":"yes"}',
  ])("refuses %s", (raw) => {
    expect(parseCallClientFrame(raw)).toBeNull();
  });
});

describe("callOriginAllowed", () => {
  const known = ["https://laika.example.com", "https://b.example.com:8450"];
  it("lets in native apps, its own pages, loopback and the configured servers", () => {
    expect(callOriginAllowed(undefined, "x", [])).toBe(true);
    expect(callOriginAllowed("https://laika.dev.local", "laika.dev.local", [])).toBe(true);
    expect(callOriginAllowed("http://localhost:3400", "127.0.0.1:3000", [])).toBe(true);
    expect(callOriginAllowed("https://laika.example.com", "10.0.0.2:3000", known)).toBe(true);
    expect(callOriginAllowed("https://b.example.com:8450", "laika.example.com", known)).toBe(true);
  });
  it("keeps other sites out", () => {
    for (const origin of ["https://evil.example", "null", "https://localhost.evil.example", "https://laika.example.com.evil.example"]) {
      expect(callOriginAllowed(origin, "laika.example.com", known)).toBe(false);
    }
  });
});
