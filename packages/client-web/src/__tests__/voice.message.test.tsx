// Voice messages in the web app: hold the microphone to record, let go to
// send; under a second is dropped, sliding left drops it, Space toggles it,
// a failed upload has Retry, a blocked microphone leaves a note. The real
// app, machine and browser recorder (`makeWebVoiceRecorder`) over a fake
// microphone and a fake `/api/transcribe`.
import { afterEach, expect, test } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/dom";
import userEvent from "@testing-library/user-event";

import { SCENARIOS_BY_ID } from "@laika/client/client-core/scenarios";
import { mountWebApp } from "@/web.app";
import { mountScenario, type ScenarioHandle } from "@/testing/mount-scenario";
import { makeWebVoiceRecorder } from "@/voice/web-voice-recorder.layer";

let handle: ScenarioHandle | null = null;
afterEach(() => {
  handle?.restore();
  handle = null;
});

/** A `MediaRecorder` that "records" three bytes of webm. */
class FakeMediaRecorder extends EventTarget {
  static isTypeSupported = (type: string) => type.startsWith("audio/webm");
  state: "inactive" | "recording" = "inactive";
  readonly mimeType: string;
  constructor(_stream: MediaStream, options?: MediaRecorderOptions) {
    super();
    this.mimeType = options?.mimeType ?? "audio/webm";
  }
  start() {
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
    const data = new Event("dataavailable") as Event & { data: Blob };
    data.data = new Blob(["abc"], { type: "audio/webm" });
    this.dispatchEvent(data);
    this.dispatchEvent(new Event("stop"));
  }
}

const boot = async (
  options: {
    readonly refuse?: string;
    readonly transcribe?: (n: number) => Promise<Response> | Response;
  } = {},
) => {
  let now = 0;
  const tracks: Array<{ stopped: boolean }> = [];
  const recorder = makeWebVoiceRecorder({
    getUserMedia: async () => {
      if (options.refuse) {
        throw Object.assign(new Error("denied"), { name: options.refuse });
      }
      const track = { stopped: false, stop: () => (track.stopped = true) };
      tracks.push(track);
      return { getTracks: () => [track] } as unknown as MediaStream;
    },
    MediaRecorder: FakeMediaRecorder as unknown as typeof MediaRecorder,
    now: () => now,
  });
  handle = await mountScenario(SCENARIOS_BY_ID["empty"]!, {
    voice: {
      recorder,
      ...(options.transcribe ? { transcribe: options.transcribe } : {}),
    },
  });
  mountWebApp();
  await waitFor(() => expect(handle!.isStreamOpen()).toBe(true));
  return {
    tracks,
    wait: (ms: number) => {
      now += ms;
    },
  };
};

const mic = () =>
  screen.findByRole("button", { name: "Record a voice message" });
/** Recording, the microphone open (not still asking for it). */
const recordingStatus = async () => {
  const status = await screen.findByRole("status", { name: /^Recording/ });
  await waitFor(() =>
    expect(status.querySelector(".composer__rec-dot--starting")).toBeNull(),
  );
  return status;
};

const hold = async (button: HTMLElement, x = 300) => {
  fireEvent.pointerDown(button, { button: 0, clientX: x, pointerId: 1 });
  await recordingStatus();
};

test("hold and release: the bubble shows at once, then the message goes with its recording", async () => {
  let answer: ((r: Response) => void) | null = null;
  const { wait, tracks } = await boot({
    transcribe: () => new Promise<Response>((r) => (answer = r)),
  });
  const button = await mic();
  await hold(button);
  // While recording, the field shows the recording: no Add button in it.
  expect(screen.queryByRole("button", { name: "Add" })).toBeNull();
  expect(screen.getByText("‹ cancel")).toBeInTheDocument();

  wait(7400);
  fireEvent.pointerUp(button, { button: 0, clientX: 300, pointerId: 1 });
  await screen.findByText("🎙 0:07 · transcribing…");
  expect(tracks.every((t) => t.stopped)).toBe(true);
  await waitFor(() => expect(handle!.transcribed).toHaveLength(1));
  expect(handle!.transcribed[0]).toMatchObject({ type: "audio/webm", size: 3 });
  expect(handle!.transcribed[0]!.url).toMatch(
    /\/api\/transcribe\?name=voice-message\.webm&durationMs=7400$/,
  );

  answer!(
    Response.json(
      {
        transcript: "move the gym to tomorrow",
        attachment: {
          kind: "audio",
          url: "/api/assets/v.webm",
          filename: "voice-message.webm",
          mimeType: "audio/webm",
          durationMs: 7400,
        },
      },
      { status: 201 },
    ),
  );
  await waitFor(() => expect(handle!.posted).toHaveLength(1));
  expect(handle!.posted[0]!.data).toMatchObject({
    content: "move the gym to tomorrow",
    attachments: [{ kind: "audio", url: "/api/assets/v.webm" }],
  });
  await screen.findByText("move the gym to tomorrow");
  expect(screen.queryByText("🎙 0:07 · transcribing…")).toBeNull();
  // The field is back, with its buttons.
  expect(screen.getByRole("button", { name: "Add" })).toBeInTheDocument();
});

test("under a second: dropped, nothing uploads", async () => {
  const { wait } = await boot();
  const button = await mic();
  await hold(button);
  wait(600);
  fireEvent.pointerUp(button, { button: 0, clientX: 300, pointerId: 1 });
  await waitFor(() =>
    expect(screen.queryByRole("status", { name: /^Recording/ })).toBeNull(),
  );
  await new Promise((r) => setTimeout(r, 30));
  expect(handle!.transcribed).toHaveLength(0);
  expect(screen.queryByText(/🎙/)).toBeNull();
});

test("sliding left past the threshold drops it", async () => {
  const { wait } = await boot();
  const button = await mic();
  await hold(button, 300);
  wait(3000);
  fireEvent.pointerMove(button, { clientX: 250, pointerId: 1 });
  expect(
    screen.getByRole("status", { name: /^Recording/ }),
  ).toBeInTheDocument();
  fireEvent.pointerMove(button, { clientX: 200, pointerId: 1 });
  await waitFor(() =>
    expect(screen.queryByRole("status", { name: /^Recording/ })).toBeNull(),
  );
  fireEvent.pointerUp(button, { clientX: 200, pointerId: 1 });
  await new Promise((r) => setTimeout(r, 30));
  expect(handle!.transcribed).toHaveLength(0);
  expect(handle!.posted).toHaveLength(0);
});

test("Space on the focused microphone starts it, and again sends it", async () => {
  const { wait } = await boot();
  const button = await mic();
  button.focus();
  await userEvent.keyboard(" ");
  await recordingStatus();
  wait(2000);
  const recording = screen.getByRole("button", {
    name: "Send the voice message",
  });
  expect(document.activeElement).toBe(recording);
  await userEvent.keyboard(" ");
  await waitFor(() => expect(handle!.posted).toHaveLength(1));
  expect(handle!.posted[0]!.data).toMatchObject({
    content: "hello from the microphone",
  });
});

test("a failed upload says so; Retry sends the kept recording", async () => {
  const { wait } = await boot({
    transcribe: (n) =>
      n === 1
        ? Response.json(
            { error: "transcription_failed", message: "Whisper is down." },
            { status: 502 },
          )
        : (undefined as unknown as Response),
  });
  const button = await mic();
  await hold(button);
  wait(2000);
  fireEvent.pointerUp(button, { button: 0, clientX: 300, pointerId: 1 });
  await screen.findByText("🎙 0:02 · failed to send");
  expect(handle!.posted).toHaveLength(0);

  await userEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(handle!.posted).toHaveLength(1));
  expect(handle!.transcribed).toHaveLength(2);
  expect(handle!.transcribed[1]!.size).toBe(3);
  expect(screen.queryByText("🎙 0:02 · failed to send")).toBeNull();
});

test("a blocked microphone leaves a note saying how to allow it", async () => {
  await boot({ refuse: "NotAllowedError" });
  const button = await mic();
  fireEvent.pointerDown(button, { button: 0, clientX: 300, pointerId: 1 });
  await screen.findByText(/blocked for this site/);
  fireEvent.pointerUp(button, { button: 0, clientX: 300, pointerId: 1 });
  expect(screen.queryByRole("status", { name: /^Recording/ })).toBeNull();
  expect(
    screen.getByRole("button", { name: "Record a voice message" }),
  ).toBeInTheDocument();
});
