import { scaled, startStack, type Stack } from "./harness/stack";
import { awaitFrame, postEvent, userMessage, type SseFrame, type WireEvent } from "./harness/api";
import { uuidv7 } from "@laika/shared/uuid-v7";

/**
 * A thread's question over the wire, no browser: a card that takes a typed
 * answer (`prompt.input`), answered with `text` through the real ingest.
 *
 * A thread itself cannot be made to ask here: the fake model never makes a
 * tool call, so no run reaches `ask_user`. The fixture plugin's
 * `/textprompttest` posts a card with the thread question's rules instead,
 * and the threads service's own tests (packages/server/threads/
 * threads.ask.test.ts) cover the thread asking, waiting and going on.
 */

vi.setConfig({ testTimeout: scaled(120_000), hookTimeout: scaled(120_000) });
const BOOT_TIMEOUT = scaled(600_000);

let stack: Stack;

beforeAll(async () => {
  stack = await startStack();
}, BOOT_TIMEOUT);

afterAll(async () => {
  await stack?.stop();
}, scaled(120_000));

const event = (frame: SseFrame): WireEvent | null =>
  frame.name === "event" ? (frame.data as WireEvent) : null;

const isTextCard = (frame: SseFrame): boolean => {
  const e = event(frame);
  const prompt = (e?.data as { prompt?: { kind?: string } } | undefined)?.prompt;
  return e?.type === "MessageCreatedEvent" && prompt?.kind === "threadQuestion";
};

const answer = (messageId: string, data: Record<string, unknown>): WireEvent => ({
  id: uuidv7(),
  type: "MessageActionSelectedEvent",
  causationId: null,
  timestamp: Date.now(),
  source: "client",
  data: { messageId, selected: null, ...data },
});

describe("api: a question that takes a typed answer", () => {
  it("takes the first typed answer, refuses a button it lacks, ignores a second answer", async () => {
    const sent = userMessage("/textprompttest");
    const [cardFrame] = await Promise.all([
      awaitFrame(stack.baseUrl, { since: sent.id, done: isTextCard, timeoutMs: 60_000 }),
      postEvent(stack.baseUrl, sent),
    ]);
    const card = event(cardFrame)!;
    const prompt = (card.data as { prompt: { buttons: unknown[]; input?: { placeholder: string } } })
      .prompt;
    expect(prompt.buttons).toEqual([]);
    expect(prompt.input).toEqual({ placeholder: "Type an answer" });

    // A button it does not have is refused.
    const bad = await fetch(`${stack.baseUrl}/api/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(answer(card.id, { selected: "Red", buttonId: "0" })),
    });
    const badBody = (await bad.json()) as { rejected?: Array<{ reason: string }> };
    expect(badBody.rejected?.[0]?.reason).toBe("unknown_button");

    // A typed answer is taken, and every client sees it with its text.
    const typed = answer(card.id, { text: "teal" });
    const [seen, posted] = await Promise.all([
      awaitFrame(stack.baseUrl, {
        since: card.id,
        done: (f) => event(f)?.id === typed.id,
        timeoutMs: 60_000,
      }),
      postEvent(stack.baseUrl, typed),
    ]);
    expect(posted.accepted?.[0]).toMatchObject({ id: typed.id, isNew: true });
    expect(event(seen)!.data).toMatchObject({ messageId: card.id, selected: null, text: "teal" });

    // The first answer wins: a second is taken as a no-op.
    const again = answer(card.id, { text: "red" });
    const second = await postEvent(stack.baseUrl, again);
    expect(second.accepted?.[0]).toMatchObject({ id: again.id, isNew: false });
  });
});
