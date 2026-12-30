export { registerPlugin, makePlugin, makeSkill } from "./make-plugin";
export type { Plugin, PluginOptions, Skill, SkillOptions } from "./make-plugin";
export { onMessage, onCommand, onEvent, onSchedule } from "./triggers";
// Event classes a plugin hands to `onEvent`.
export { CallEndedEvent, MessageActionSelectedEvent } from "@laika/shared/events";
/**
 * Time parsing, shared so a plugin does not hand-roll its own.
 *
 * ⚠️ English-only — see core/entities.ts. Use each as a FIRST PASS with your
 * existing parser as the fallback (`parseClockTime(t) ?? myRegex(t)`), or you
 * regress every Portuguese message.
 */
export {
  parseClockTime,
  extractWhenPhrase,
  parseIsoDate,
  hasTimeExpression,
} from "../core/entities";
export type {
  MessageHandler,
  CommandHandler,
  EventHandler,
  ScheduleHandler,
  MessageTrigger,
  CommandTrigger,
  EventTrigger,
  ScheduleTrigger,
  Trigger,
} from "./triggers";
export type {
  HandlerContextBase,
  BrowserCapability,
  BrowserPage,
  MsgCtx,
  CmdCtx,
  EvtCtx,
  SchedCtx,
  KVStore,
  PluginLogger,
  SkillLogger,
  AiCapability,
  BashCapability,
  HttpCapability,
  HttpFetchOptions,
  HttpExtractLinksOptions,
  HttpExtractedLink,
  AgentCapability,
  McpCapability,
  McpConnectOptions,
  McpConnectResult,
  MemoryCapability,
  MemoryRecord,
  RecalledMemory,
  RememberResult,
  AssetsCapability,
  PluginTool,
  SharedPluginTool,
  SkillTool,
  AgentStep,
  AgentResult,
  AgentStopReason,
  EventLogCapability,
  PluginRoute,
  RouteCtx,
  RequestObserver,
} from "./plugins.context";
export type { SidebarProvider } from "./plugin-sidebar";
export type {
  SidebarPanelContent,
  SidebarPanelRow,
  SidebarPanelDot,
} from "@laika/shared/sidebar";
export type {
  CallBookmark,
  CallBriefingCtx,
  CallEndedCtx,
  CallMode,
  EndedCall,
} from "./plugins.call";
export type { CallEndReason } from "@laika/shared/call";
/** A question with its own rules, for `ctx.reply(text, { prompt })`. */
export { questionPrompt } from "@laika/shared/message.prompt";
export type { MessagePrompt, PromptButton } from "@laika/shared/message.prompt";
export type {
  Attachment,
  AttachmentKind,
  ImageAttachment,
  MarkdownAttachment,
  AudioAttachment,
  UrlAttachment,
} from "@laika/shared/attachment";
