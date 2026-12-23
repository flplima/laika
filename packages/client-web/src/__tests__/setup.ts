import "@testing-library/jest-dom/vitest";
import { afterEach } from "vitest";
import { cleanupMountedWebApps } from "@/web.app";

// Clean up any mounted web runtime fibers and DOM containers between tests.
afterEach(cleanupMountedWebApps);

// jsdom implements neither of these, and both are called on every message that
// lands. Without the stubs each scenario test fails on an unrelated "not a function".
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}
if (!globalThis.matchMedia) {
  globalThis.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof globalThis.matchMedia;
}

// jsdom has no 2D canvas: without this each call screen logs "not
// implemented". The figure draws nothing without a context.
HTMLCanvasElement.prototype.getContext = (() =>
  null) as unknown as typeof HTMLCanvasElement.prototype.getContext;
