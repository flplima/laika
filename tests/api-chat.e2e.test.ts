import { scaled, startStack, type Stack } from "./harness/stack";
import {
  awaitFrame,
  frameContent,
  isAssistantMessage,
  postEvent,
  userMessage,
  type WireEvent,
} from "./harness/api";

/**
 * The wire protocol, against a real server, with no browser involved.
 *
 * This is the floor the two client suites stand on: if `POST /api/events` →
 * skill dispatch → `GET /api/events` (SSE) doesn't round-trip here, a failure
 * in the browser suites tells you nothing about the browser. Keeping it
 * separate means a protocol regression is one failing test with a readable
 * message, not three flaky ones.
 */

// The hook timeout is the one that matters — booting core (19 skills + the
// MiniLM classifier) dwarfs any assertion here, so hooks get the same budget.
vi.setConfig({ testTimeout: scaled(120_000), hookTimeout: scaled(120_000) });
const BOOT_TIMEOUT = scaled(600_000);

let stack: Stack;

beforeAll(async () => {
  stack = await startStack();
}, BOOT_TIMEOUT);

afterAll(async () => {
  await stack?.stop();
}, scaled(120_000));

describe("api: send and receive", () => {
  it("answers a free-text message through the conversational fallback", async () => {
    // Deliberately not phrased like any skill's training examples ("hello",
    // "set an alarm", …): this must miss the classifier and fall through to the
    // conversational responder, which is the path that calls the AI service.
    const content = "zzq unclassifiable probe 8317 from the e2e suite";
    const sent = userMessage(content);

    const [reply] = await Promise.all([
      // `since` is the message's own id, which is what keeps these tests
      // independent: the log is shared for the whole file, so a stream opened
      // without a cursor is replayed EVERY earlier reply first and would match
      // one of those instead of this exchange. UUIDv7 sorts by time, so an id
      // minted a moment ago excludes everything that came before it.
      awaitFrame(stack.baseUrl, {
        since: sent.id,
        done: isAssistantMessage,
        timeoutMs: 60_000,
      }),
      postEvent(stack.baseUrl, sent),
    ]);

    const text = frameContent(reply);
    // `[fake-ai]` proves the offline provider answered — i.e. this run cost
    // nothing — and the echoed content proves the reply belongs to THIS
    // message and not to something left over in the log.
    expect(text).toContain("[fake-ai]");
    expect(text).toContain(content);

    // The reply is caused by the message, which is what makes the event log
    // traceable; a null causationId here would break message-detail views.
    expect((reply.data as WireEvent).causationId).toBeTruthy();
  });

  it("runs a command skill without touching the AI at all", async () => {
    // `selftest` is matched by command prefix, before the classifier and before
    // any model call — the one reply in the system that is fully deterministic.
    const sent = userMessage("selftest");
    const [reply] = await Promise.all([
      awaitFrame(stack.baseUrl, {
        since: sent.id,
        done: isAssistantMessage,
        timeoutMs: 60_000,
      }),
      postEvent(stack.baseUrl, sent),
    ]);

    expect(frameContent(reply)).toContain("Self-test command received!");
    expect(frameContent(reply)).not.toContain("[fake-ai]");
  });

  it("replays what was said from a cursor, which is how a client reconnects", async () => {
    const content = "zzq replay probe 4471 from the e2e suite";
    const sent = userMessage(content);

    await Promise.all([
      awaitFrame(stack.baseUrl, {
        since: sent.id,
        done: isAssistantMessage,
        timeoutMs: 60_000,
      }),
      postEvent(stack.baseUrl, sent),
    ]);

    // A fresh connection with no cursor must be able to see the whole
    // conversation again — this is exactly what the web client does on every
    // reload, since it persists nothing.
    const replayed = await awaitFrame(stack.baseUrl, {
      timeoutMs: 60_000,
      done: (frame) =>
        frame.name === "event" &&
        (frame.data as WireEvent).id === sent.id,
    });

    expect(
      ((replayed.data as WireEvent).data as { content: string }).content,
    ).toBe(content);
  });

  it("rejects a duplicate event instead of answering it twice", async () => {
    const sent = userMessage("zzq duplicate probe 9902 from the e2e suite");

    const first = await postEvent(stack.baseUrl, sent);
    const second = await postEvent(stack.baseUrl, sent);

    expect(first.accepted?.[0]?.isNew).toBe(true);
    // Same id, second time: the log is idempotent, so a client retrying a POST
    // after a flaky connection cannot fork the conversation.
    expect(second.accepted?.[0]?.isNew).toBe(false);
  });
});
