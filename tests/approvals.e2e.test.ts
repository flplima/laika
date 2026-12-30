import { scaled, startStack, type Stack } from "./harness/stack";
import { awaitFrame, postEvent, userMessage, type SseFrame, type WireEvent } from "./harness/api";
import { uuidv7 } from "@laika/shared/uuid-v7";

/**
 * Approvals over the wire, no browser: a call to an `ask` tool is parked as a
 * card, nothing runs, and the client's Approve button runs it once.
 *
 * The call is made without a model: the fixture plugin's `/approvaltest`
 * command calls its own `ask` tool through `ctx.ownTools()`, which is gated
 * like any agent's call (origin `handler`).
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

const isApprovalCard = (frame: SseFrame): boolean => {
  const e = event(frame);
  const prompt = (e?.data as { prompt?: { kind?: string } } | undefined)?.prompt;
  return e?.type === "MessageCreatedEvent" && prompt?.kind === "approval";
};

const contentOf = (frame: SseFrame): string =>
  String((event(frame)?.data as { content?: unknown } | undefined)?.content ?? "");

interface ActionRow {
  id: string;
  status: string;
  tool: string;
  outcome?: string;
  messageId?: string;
  cause: { id: string; content: string } | null;
}

const listActions = async (): Promise<ActionRow[]> => {
  const res = await fetch(`${stack.baseUrl}/api/actions?limit=10`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { actions: ActionRow[] }).actions;
};

/** Every event the server holds after `since`, by polling. */
const eventsSince = async (since: string): Promise<WireEvent[]> => {
  const res = await fetch(`${stack.baseUrl}/api/events/poll?since=${since}`);
  const body = (await res.json()) as { events?: WireEvent[] } | WireEvent[];
  return Array.isArray(body) ? body : (body.events ?? []);
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("api: a tool that asks first", () => {
  it("parks the call as a card, runs nothing, and runs it once on Approve", async () => {
    const sent = userMessage("/approvaltest");
    const [cardFrame] = await Promise.all([
      awaitFrame(stack.baseUrl, { since: sent.id, done: isApprovalCard, timeoutMs: 60_000 }),
      postEvent(stack.baseUrl, sent),
    ]);
    const card = event(cardFrame)!;
    const data = card.data as {
      content: string;
      prompt: { buttons: Array<{ id: string; label: string }>; capturesComposer: boolean };
      metadata: { card: { title: string; icon: string; body: Array<{ kind: string; rows: unknown }> } };
    };
    expect(data.content).toBe("Approve delete_note? id: 42 · title: Buy milk");
    expect(data.prompt.buttons.map((b) => b.id)).toEqual(["approve", "deny"]);
    expect(data.prompt.capturesComposer).toBe(false);
    expect(data.metadata.card).toMatchObject({
      title: "delete_note",
      icon: "🔐",
      body: [{ kind: "keyValue", rows: [{ key: "id", value: "42" }, { key: "title", value: "Buy milk" }] }],
    });

    // The handler was told to wait; nothing ran.
    await sleep(scaled(500));
    const before = await eventsSince(sent.id);
    expect(before.some((e) => String(e.data?.content ?? "").startsWith("gate said:"))).toBe(true);
    expect(before.some((e) => String(e.data?.content ?? "").includes("e2e tool ran"))).toBe(false);
    // The request itself never reaches a client: it holds the raw args.
    expect(before.some((e) => e.type === "ActionRequestedEvent")).toBe(false);
    const parked = (await listActions())[0]!;
    expect(parked).toMatchObject({ status: "requested", tool: "test-greet__delete_note", messageId: card.id });
    expect(parked.cause?.content).toBe("/approvaltest");

    // Typing "approve" approves nothing.
    await postEvent(stack.baseUrl, userMessage("approve"));
    await sleep(scaled(500));
    expect((await listActions())[0]!.status).toBe("requested");

    // The client's Approve button: it runs, once.
    const press: WireEvent = {
      id: uuidv7(),
      type: "MessageActionSelectedEvent",
      causationId: null,
      timestamp: Date.now(),
      source: "client",
      data: { messageId: card.id, selected: "Approve", buttonId: "approve" },
    };
    const [ran] = await Promise.all([
      awaitFrame(stack.baseUrl, {
        since: press.id,
        done: (f) => contentOf(f).includes("e2e tool ran: deleted note 42"),
        timeoutMs: 60_000,
      }),
      postEvent(stack.baseUrl, press),
    ]);
    expect(contentOf(ran)).toBe("e2e tool ran: deleted note 42");

    // A second press changes nothing.
    await postEvent(stack.baseUrl, { ...press, id: uuidv7(), timestamp: Date.now() });
    await sleep(scaled(800));
    const after = await eventsSince(sent.id);
    expect(after.filter((e) => String(e.data?.content ?? "").includes("e2e tool ran")).length).toBe(1);
    expect(after.filter((e) => e.type === "ActionStartedEvent").length).toBe(1);
    const done = (await listActions())[0]!;
    expect(done).toMatchObject({ id: parked.id, status: "finished", outcome: "ok" });
  });
});
