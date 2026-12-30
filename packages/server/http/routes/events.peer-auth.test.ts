/**
 * The peer token and the sensitive-event rule on /api/events: a sensitive
 * event goes only to a peer stream that presented LAIKA_PEER_TOKEN.
 */
import { Option } from "effect";
import { SENSITIVE_EVENT_TYPES } from "../../events/events.sensitive";
import { mayReceive, peerTokenMatches } from "./events";

const SENSITIVE = "TestSensitiveEvent";

beforeAll(() => {
  (SENSITIVE_EVENT_TYPES as Set<string>).add(SENSITIVE);
});
afterAll(() => {
  (SENSITIVE_EVENT_TYPES as Set<string>).delete(SENSITIVE);
});

describe("peerTokenMatches", () => {
  const token = Option.some("s3cret-token");
  it("accepts the configured bearer token", () => {
    expect(peerTokenMatches(token, "Bearer s3cret-token")).toBe(true);
    expect(peerTokenMatches(token, "bearer  s3cret-token ")).toBe(true);
  });
  it("refuses a wrong, missing or malformed one", () => {
    expect(peerTokenMatches(token, "Bearer s3cret-tokem")).toBe(false);
    expect(peerTokenMatches(token, "Bearer s3cret")).toBe(false);
    expect(peerTokenMatches(token, undefined)).toBe(false);
    expect(peerTokenMatches(token, "s3cret-token")).toBe(false);
  });
  it("never matches when no token is configured", () => {
    expect(peerTokenMatches(Option.none(), "Bearer anything")).toBe(false);
    expect(peerTokenMatches(Option.some(""), "Bearer ")).toBe(false);
  });
});

describe("mayReceive", () => {
  it("sends a sensitive event only to an authorized peer", () => {
    expect(mayReceive(SENSITIVE, { peer: true, authorized: true })).toBe(true);
    // A peer without the token (or with none configured).
    expect(mayReceive(SENSITIVE, { peer: true, authorized: false })).toBe(false);
    // A client: SSE or poll.
    expect(mayReceive(SENSITIVE, { peer: false, authorized: false })).toBe(false);
  });
  it("leaves the other events as before", () => {
    expect(mayReceive("MessageCreatedEvent", { peer: false, authorized: false })).toBe(true);
    expect(mayReceive("MessageCreatedEvent", { peer: true, authorized: false })).toBe(true);
    // Not client-visible: peers only.
    expect(mayReceive("PluginDispatchRequestedEvent", { peer: false, authorized: false })).toBe(false);
    expect(mayReceive("PluginDispatchRequestedEvent", { peer: true, authorized: false })).toBe(true);
  });
  it("sends a job's wait and progress to the apps, its start and end (paths, output) to peers only", () => {
    const client = { peer: false, authorized: false };
    const peer = { peer: true, authorized: false };
    expect(mayReceive("ThreadJobAwaitedEvent", client)).toBe(true);
    expect(mayReceive("ThreadJobProgressEvent", client)).toBe(true);
    expect(mayReceive("ThreadJobStartedEvent", client)).toBe(false);
    expect(mayReceive("ThreadJobFinishedEvent", client)).toBe(false);
    expect(mayReceive("ThreadJobStartedEvent", peer)).toBe(true);
    expect(mayReceive("ThreadJobFinishedEvent", peer)).toBe(true);
  });
});
