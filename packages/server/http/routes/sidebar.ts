import { Effect } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type { SidebarPanelsResponse } from "@laika/shared/sidebar";
import { loadSidebarPanels } from "../../plugins/plugin-sidebar";
import { SkillRegistry } from "../../plugins/plugins.registry";

/**
 * The panels plugins add to the apps' drawer.
 *
 *   GET /api/sidebar  → SidebarPanelsResponse
 *
 * Providers run concurrently, 3 s each; one that fails is skipped, so this
 * answers 200 with the others' panels (see plugins/plugin-sidebar.ts).
 */
export const getSidebarHandler = Effect.gen(function* () {
  const registry = yield* SkillRegistry;
  const panels = yield* loadSidebarPanels(registry.sidebarProviders);
  const body: SidebarPanelsResponse = { panels };
  return yield* HttpServerResponse.json(body);
});
