import { Data } from "effect";

export class EventLogError extends Data.TaggedError("EventLogError")<{
  readonly cause: unknown;
  readonly message: string;
}> {}

/** A failed call to a LanguageModel adapter (Anthropic, Gemini, OpenAI). */
export class LanguageModelError extends Data.TaggedError("LanguageModelError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

/** A failed speech-to-text call (Whisper or Gemini audio). */
export class TranscriberError extends Data.TaggedError("TranscriberError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

/** A live voice session could not be opened (Gemini Live). */
export class RealtimeVoiceError extends Data.TaggedError("RealtimeVoiceError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class ClassifierError extends Data.TaggedError("ClassifierError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class PushError extends Data.TaggedError("PushError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class BashError extends Data.TaggedError("BashError")<{
  readonly command: string;
  readonly stderr: string;
}> {}

export class BrowserError extends Data.TaggedError("BrowserError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class SkillError extends Data.TaggedError("SkillError")<{
  readonly skill: string;
  readonly handler: string;
  readonly cause: unknown;
}> {}

export class ProjectionError extends Data.TaggedError("ProjectionError")<{
  readonly projection: string;
  readonly cause: unknown;
}> {}

export class AgentError extends Data.TaggedError("AgentError")<{
  readonly message: string;
  readonly stopReason?: string;
  readonly cause?: unknown;
  /** Tokens the run spent before it broke (AgentResult.usage). */
  readonly usage?: { readonly inputTokens: number; readonly outputTokens: number };
}> {}

export class AgentToolError extends Data.TaggedError("AgentToolError")<{
  readonly tool: string;
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class HttpError extends Data.TaggedError("HttpError")<{
  readonly url: string;
  readonly message: string;
  readonly status?: number;
  readonly cause?: unknown;
}> {}

export class McpError extends Data.TaggedError("McpError")<{
  /** The MCP server URL the failure relates to. */
  readonly serverUrl: string;
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class MemoryError extends Data.TaggedError("MemoryError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class AssetError extends Data.TaggedError("AssetError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

/**
 * A failed DecisionModel request (Jev, Gemini Decision). Carries the vendor's
 * own classification where it has one — `tag` is the failure reason
 * (`RateLimitError`, `safety`, …) and `retryable` says whether retrying could
 * help — so callers can log something useful without knowing any client.
 */
export class DecisionModelError extends Data.TaggedError("DecisionModelError")<{
  readonly message: string;
  readonly tag?: string;
  readonly retryable?: boolean;
  readonly status?: number;
  readonly cause?: unknown;
}> {}

export class ScheduleNotFound extends Data.TaggedError("ScheduleNotFound")<{
  readonly id: string;
}> {}

/** No "Always allow" rule in force has this id. */
export class ActionRuleNotFound extends Data.TaggedError("ActionRuleNotFound")<{
  readonly id: string;
}> {}

/** Skill schedules are code: they can be paused, never deleted. */
export class ScheduleNotDeletable extends Data.TaggedError(
  "ScheduleNotDeletable",
)<{
  readonly id: string;
}> {}

/** A thread could not be spawned, found, or cancelled. */
export class ThreadError extends Data.TaggedError("ThreadError")<{
  readonly message: string;
  readonly cause?: unknown;
  /** `name_taken`: a spawn asked for a name another thread has. */
  readonly code?: "name_taken";
}> {}

/** `ctx.call.invite` was refused: an unknown mode, or options out of range. */
export class CallInviteError extends Data.TaggedError("CallInviteError")<{
  readonly message: string;
}> {}
