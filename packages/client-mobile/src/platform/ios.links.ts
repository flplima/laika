// Opening a link from a message, on whichever runtime this build is in.
//
// The seam exists because the two runtimes have nothing in common here: the
// native shell hands the URL to UIKit through a NativeModule, and browser
// environments use `window.open`. Everything else about a link — how it is
// parsed, styled and tapped — is shared.

import { isNativeShell } from './ios.runtime.js';

declare const NativeModules:
  | { Device?: { openURL(url: string, cb: (opened: boolean) => void): void } }
  | undefined;

/**
 * Schemes a message is allowed to open.
 *
 * Message markdown is **model-authored**, and on the web build a link lands in
 * `window.open` — so `javascript:` is a script the page runs, and a custom
 * scheme is whatever app claims it. Neither is something a chat reply should be
 * able to reach. The native side re-checks this in Swift rather than trusting
 * the caller, because that check is the one on the far side of the bridge.
 */
const ALLOWED = new Set(['http:', 'https:', 'mailto:', 'tel:']);

export const isOpenableUrl = (url: string): boolean => {
  try {
    // A relative href has no scheme and no business being opened externally;
    // the base here only makes the parse succeed so the scheme can be judged.
    return ALLOWED.has(new URL(url, 'https://laika.invalid').protocol);
  } catch {
    return false;
  }
};

/**
 * Open `url` outside the app. Returns whether it was even attempted, so a
 * caller can stay quiet about a link it was never going to open.
 */
export const openExternalUrl = (url: string): boolean => {
  if (!isOpenableUrl(url)) return false;

  if (isNativeShell()) {
    try {
      NativeModules?.Device?.openURL?.(url, () => {
        /* nothing to do — UIKit owns the outcome from here */
      });
      return true;
    } catch {
      return false;
    }
  }

  try {
    // Browser environment: plain window.open with `noopener`.
    (globalThis as { open?: (u: string, t?: string, f?: string) => unknown }).open?.(
      url,
      '_blank',
      'noopener,noreferrer',
    );
    return true;
  } catch {
    return false;
  }
};
