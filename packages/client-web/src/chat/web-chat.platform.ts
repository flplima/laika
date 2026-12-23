import { Layer } from "effect";
import {
  clientLayer,
  type ClientServices,
} from "@laika/client/client-core/services/client.layer";
import {
  callLayer,
  type CallServices,
} from "@laika/client/client-core/services/call.layer";
import type { CallAudio } from "@laika/client/client-core/services/call-audio.service";
import type {
  OpenEventStream,
  ServerEventsDeps,
} from "@laika/client/client-core/server-events";
import type {
  ILocalDatabaseAdapter,
  Message,
} from "@laika/client/client-core/message";
import {
  makeServerDirectory,
  type ServerDirectory,
} from "@laika/client/client-core/services/server-directory.service";
import { makeWebCallAudio } from "@/call/web-call-audio.layer";
import { makeWebVoiceRecorder } from "@/voice/web-voice-recorder.layer";
import type { VoiceRecorder } from "@laika/client/client-core/services/voice-recorder.service";
import { uuidv7 } from "@laika/shared/uuid-v7";

const CLIENT_ID_KEY = "laika_client_id";

/**
 * This whole file is the *platform seam* — the only thing the web client has to
 * supply for `@laika/client/client-core` to run. The state machine, the local
 * event vocabulary and the `/api/events` protocol all come from shared and are
 * byte-for-byte the same ones the iOS app runs; what differs is exactly what
 * you would expect to differ between a browser and a native shell: where the
 * client id is kept, and where messages are stored. Concretely, this file
 * supplies the machine's two Effect services as a Layer
 * ({@link createWebAppLayer}).
 *
 * Compare `packages/mobile-app/src/state/platform.ts`, which fills the same seam
 * with native KV and the Swift SSE module.
 *
 * Because it is the only seam, it is also the only thing a test or a story has
 * to replace to run the whole app against a fake server — see
 * {@link setPlatformOptionsForTesting} at the bottom of this file.
 */

const getClientId = (): string => {
  try {
    const existing = localStorage.getItem(CLIENT_ID_KEY);
    if (existing) return existing;
    const fresh = uuidv7();
    localStorage.setItem(CLIENT_ID_KEY, fresh);
    return fresh;
  } catch {
    // Private mode / storage disabled: a per-tab id still lets the server
    // de-duplicate this connection's own echoes for the life of the session.
    return uuidv7();
  }
};

/**
 * In-memory message store.
 *
 * Deliberately not persisted, and paired with a cursor that always reports
 * `null` below. The two decisions are one decision: the server replays from a
 * cursor, so persisting the cursor while *not* persisting messages would open
 * an empty chat on every reload and then ask the server only for what happened
 * since. Storing neither means every load does a full replay and is always
 * correct. Swap both together — an IndexedDB adapter plus a localStorage cursor
 * — when the message volume makes a full replay too slow.
 */
export class MemoryDatabaseAdapter implements ILocalDatabaseAdapter {
  // Keyed by id: every load replays the whole log through here, and a
  // linear search per save made that quadratic in the history.
  private messages = new Map<string, Message>();

  async initialize(): Promise<void> {}

  async createMessage(
    type: string,
    content: string,
    role: string,
  ): Promise<Message> {
    return this.createMessageWithId(
      uuidv7(),
      type,
      content,
      role,
      new Date().toISOString(),
    );
  }

  async createMessageWithId(
    id: string,
    type: string,
    content: string,
    role: string,
    createdAt: string,
    metadata?: string,
  ): Promise<Message> {
    const message: Message = { id, type, content, role, createdAt, metadata };
    this.messages.set(id, message);
    return message;
  }

  async getAllMessages(): Promise<Message[]> {
    return [...this.messages.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  async getRecentMessages(limit = 25): Promise<Message[]> {
    const all = await this.getAllMessages();
    return all.slice(-limit);
  }

  async getOlderMessages(beforeId: string, limit = 25): Promise<Message[]> {
    const all = await this.getAllMessages();
    return all.filter((m) => m.id < beforeId).slice(-limit);
  }

  async getMaxMessageId(): Promise<string | null> {
    const all = await this.getAllMessages();
    return all.length ? all[all.length - 1]!.id : null;
  }

  async resetDatabase(): Promise<void> {
    this.messages.clear();
  }
}

const defaultDatabase = new MemoryDatabaseAdapter();

/**
 * What a test or a story may swap out. Everything is optional; whatever is left
 * unset keeps the production behaviour, so a harness only has to name the seams
 * it actually cares about.
 */
export interface WebPlatformOptions {
  /** The API base to start on (default `/api`, this page's own origin). */
  apiBaseUrl?: string;
  openStream?: OpenEventStream;
  /** Message store. Pass a fresh one per test — the default is a module singleton. */
  database?: ILocalDatabaseAdapter;
  getClientId?: () => string;
  cursor?: ServerEventsDeps["cursor"];
  /**
   * Extra Effect services for the app machine, merged over the platform's —
   * a test passes a TestClock here so it controls the machine's timers.
   */
  services?: Layer.Layer<never>;
  /** The voice call's audio and socket: a test passes a scripted one. */
  callAudio?: CallAudio["Service"];
  /** The composer's recorder: a test passes a fake microphone. */
  voiceRecorder?: VoiceRecorder["Service"];
}

/**
 * Test seam. `<App/>` boots with no props, so a harness installs its fakes here
 * *before* rendering; nothing in `App.tsx` or `ChatPane.tsx` knows it exists.
 *
 * Mirrors `setPlatformOptionsForTesting` in the iOS client — deliberately, so
 * the shared scenarios in `@laika/client/client-core/scenarios` can be mounted
 * the same way against either renderer.
 */
let platformOptionsOverride: WebPlatformOptions | null = null;
export function setPlatformOptionsForTesting(
  options: WebPlatformOptions | null,
): void {
  platformOptionsOverride = options;
}

/**
 * Resolved per actor start, not once at module load: the machine is created
 * when this module is first imported, long before a test gets to install its
 * override, and `useAppActor` starts a fresh actor per mount.
 */
const currentDatabase = (): ILocalDatabaseAdapter =>
  platformOptionsOverride?.database ?? defaultDatabase;

/** The recorder of the app mounted last, for the waveform's level. */
let currentRecorder: VoiceRecorder["Service"] | null = null;

/** The microphone's level now, 0..1, read by the recording waveform. */
export const currentVoiceLevel = (): number => currentRecorder?.level() ?? 0;

/** The server directory of the app mounted last (one per mount). */
let currentDirectory: ServerDirectory["Service"] | null = null;

/**
 * The API base this client talks to now. Exported for callers outside the
 * state machine.
 */
export const currentApiBaseUrl = (): string =>
  currentDirectory?.snapshot().baseUrl ??
  platformOptionsOverride?.apiBaseUrl ??
  "/api";

/**
 * The servers this client may use. It starts on the origin that served it
 * (relative on purpose: this app is served by the API's own origin in both
 * dev and prod, so there is no host to configure), then asks it for the
 * others (`GET /api/servers`). Two or more → the highest priority that
 * answers, cross-origin; none → today's single server.
 */
const createDirectory = (): ServerDirectory["Service"] =>
  makeServerDirectory({
    servers: [platformOptionsOverride?.apiBaseUrl ?? "/api"],
    discover: true,
  });

const currentDeps = (
  directory: ServerDirectory["Service"],
): ServerEventsDeps => ({
  get apiBaseUrl() {
    return directory.snapshot().baseUrl;
  },
  currentNode: () => directory.snapshot().node,
  getClientId: platformOptionsOverride?.getClientId ?? getClientId,
  cursor: platformOptionsOverride?.cursor ?? {
    // See MemoryDatabaseAdapter — always a full replay, never a partial one.
    get: () => null,
    set: () => {},
  },
  // Default transport (streaming fetch + frame parser), which is right here.
  ...(platformOptionsOverride?.openStream
    ? { openStream: platformOptionsOverride.openStream }
    : {}),
});

/**
 * The Effect services the XState app actor runs on (`LocalDatabase` +
 * `ServerEvents`), resolved per mount so `mountScenario` test overrides
 * and `TestClock` work identically across tests and production.
 */
export const createWebAppLayer = (): Layer.Layer<ClientServices> => {
  const directory = createDirectory();
  currentDirectory = directory;
  const recorder =
    platformOptionsOverride?.voiceRecorder ?? makeWebVoiceRecorder();
  currentRecorder = recorder;
  const layer = clientLayer({
    database: currentDatabase(),
    serverEvents: currentDeps(directory),
    directory,
    recorder,
  });
  const services = platformOptionsOverride?.services;
  return services ? Layer.merge(layer, services) : layer;
};

/**
 * The Effect services the call actor runs on: the browser's audio, on the
 * server the app uses at the moment a call starts.
 */
export const createWebCallLayer = (): Layer.Layer<CallServices> =>
  callLayer({
    audio: platformOptionsOverride?.callAudio ?? makeWebCallAudio(),
    apiBaseUrl: currentApiBaseUrl,
  });
