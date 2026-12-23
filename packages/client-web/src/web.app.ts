import { createElement, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import {
  startAppHost,
  type AppHost,
} from "@laika/client/client-core/app-machine";
import {
  linkCallInvites,
  refreshModesOnConnect,
  startCallHost,
  type CallHost,
} from "@laika/client/client-core/call-machine";
import { useCallView, useChatView } from "@laika/client/react/app.hooks";
import {
  createWebAppLayer,
  createWebCallLayer,
  currentVoiceLevel,
} from "@/chat/web-chat.platform";

// ---------------------------------------------------------------------------
// XState decides, React renders.
//
// The XState app actor (`startAppHost`) is the state runtime. React only
// draws its chat Model through the shared `viewChat` and the React binding
// (`useChatView`), and every Msg the view emits goes to the actor as user
// input, so what the user does shows in the same frame. A voice call has its
// own actor (`startCallHost`), drawn on the same screen.
// ---------------------------------------------------------------------------

/** The root component: the app shell around the shared chat view. */
function WebApp({
  host,
  call,
}: {
  readonly host: AppHost;
  readonly call: CallHost;
}): ReactNode {
  return createElement(
    "div",
    { className: "app" },
    createElement(
      "main",
      { className: "app__chat" },
      useChatView(host, useCallView(call), currentVoiceLevel),
    ),
  );
}

/**
 * Scrolling near the top of the transcript asks the actor for older
 * messages. In `flex-direction: column-reverse`, `scrollTop` is 0 at the
 * bottom and negative (`-maxScroll`) at the top, where older messages sit.
 */
const listenForScrollToOlder = (host: AppHost): (() => void) => {
  const onScroll = (e: Event) => {
    const el = e.target;
    if (
      !(el instanceof HTMLElement) ||
      !el.classList.contains("chat__scroll")
    ) {
      return;
    }
    const maxScroll = el.scrollHeight - el.clientHeight;
    if (maxScroll <= 0) return;
    const distanceToTop = maxScroll - Math.abs(el.scrollTop);
    if (distanceToTop <= 120) {
      host.send({ _tag: "RequestedLoadOlderMessages" }, { userInput: true });
    }
  };
  document.addEventListener("scroll", onScroll, {
    capture: true,
    passive: true,
  });
  return () => {
    document.removeEventListener("scroll", onScroll, { capture: true });
  };
};

/**
 * A press anywhere outside the composer lets go of the field, as on a phone:
 * the keyboard goes down and the buttons around the field come back. The
 * field's own blur tells the app machine.
 */
const listenForPressOutside = (wrapper: HTMLElement): (() => void) => {
  const onPointerDown = (e: PointerEvent) => {
    const input = wrapper.querySelector<HTMLTextAreaElement>("#composer-input");
    if (!input || document.activeElement !== input) return;
    const inside =
      e.target instanceof Element && e.target.closest(".composer") !== null;
    if (!inside) input.blur();
  };
  document.addEventListener("pointerdown", onPointerDown, true);
  return () => document.removeEventListener("pointerdown", onPointerDown, true);
};

/**
 * Press and hold the intent button to open the intent rail: a long press
 * clicks it, and the click its release fires is swallowed.
 */
const listenForLongPress = (wrapper: HTMLElement): (() => void) => {
  let pressTimer: ReturnType<typeof setTimeout> | null = null;
  let suppressReleaseClick = false;
  const clearPressTimer = () => {
    if (pressTimer !== null) {
      clearTimeout(pressTimer);
      pressTimer = null;
    }
  };
  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    const target =
      e.target instanceof Element
        ? e.target.closest<HTMLButtonElement>(".composer__intent-btn")
        : null;
    if (!target) return;
    clearPressTimer();
    suppressReleaseClick = false;
    pressTimer = setTimeout(() => {
      pressTimer = null;
      suppressReleaseClick = true;
      target.click();
    }, 320);
  };
  const onPointerEnd = () => {
    clearPressTimer();
  };
  const onCaptureClick = (e: MouseEvent) => {
    if (!suppressReleaseClick || !e.isTrusted) return;
    const target =
      e.target instanceof Element
        ? e.target.closest<HTMLButtonElement>(".composer__intent-btn")
        : null;
    if (target) {
      suppressReleaseClick = false;
      e.stopImmediatePropagation();
      e.preventDefault();
    }
  };
  wrapper.addEventListener("pointerdown", onPointerDown);
  wrapper.addEventListener("pointerup", onPointerEnd);
  wrapper.addEventListener("pointercancel", onPointerEnd);
  wrapper.addEventListener("click", onCaptureClick, true);
  return () => {
    clearPressTimer();
    wrapper.removeEventListener("pointerdown", onPointerDown);
    wrapper.removeEventListener("pointerup", onPointerEnd);
    wrapper.removeEventListener("pointercancel", onPointerEnd);
    wrapper.removeEventListener("click", onCaptureClick, true);
  };
};

/**
 * Escape closes the threads drawer, or else lets go of the main composer
 * (its blur tells the actor, and the buttons around it come back).
 */
const listenForEscape = (host: AppHost): (() => void) => {
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    if (host.model().sidebarOpen) {
      e.preventDefault();
      host.send({ _tag: "ClosedSidebar" }, { userInput: true });
      return;
    }
    const active = document.activeElement;
    if (active instanceof HTMLElement && active.id === "composer-input") {
      e.preventDefault();
      active.blur();
    }
  };
  document.addEventListener("keydown", onKeyDown);
  return () => document.removeEventListener("keydown", onKeyDown);
};

// ---------------------------------------------------------------------------
// Mount & cleanup
// ---------------------------------------------------------------------------

const activeAppCleanups = new Set<() => void>();

export function cleanupMountedWebApps(): void {
  for (const fn of activeAppCleanups) {
    fn();
  }
  activeAppCleanups.clear();
}

export function mountWebApp(targetContainer?: HTMLElement): {
  container: HTMLElement;
  unmount: () => void;
} {
  const wrapper =
    targetContainer ??
    (() => {
      const el = document.createElement("div");
      document.body.appendChild(el);
      return el;
    })();

  const app = startAppHost(createWebAppLayer());
  const call = startCallHost(createWebCallLayer());
  const stopModes = refreshModesOnConnect(app, call);
  const root = createRoot(wrapper);
  // The first frame is drawn before this returns, as it was before React.
  flushSync(() => {
    root.render(
      createElement(WebApp, { host: linkCallInvites(app, call), call }),
    );
  });

  const stopScroll = listenForScrollToOlder(app);
  const stopLongPress = listenForLongPress(wrapper);
  const stopPressOutside = listenForPressOutside(wrapper);

  // The composer does not take the focus on open: no keyboard on a phone
  // until the field is tapped.
  const stopEscape = listenForEscape(app);
  const unmount = () => {
    stopPressOutside();
    stopEscape();
    stopLongPress();
    stopScroll();
    activeAppCleanups.delete(unmount);
    root.unmount();
    stopModes();
    call.stop();
    app.stop();
    if (!targetContainer && wrapper.parentNode) {
      wrapper.parentNode.removeChild(wrapper);
    } else {
      wrapper.innerHTML = "";
    }
  };
  activeAppCleanups.add(unmount);

  return { container: wrapper, unmount };
}
