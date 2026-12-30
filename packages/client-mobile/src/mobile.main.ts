import './platform/ios.polyfills.js';
import { mountIosApp } from './mobile.app.js';
import {
  notificationRequestJson,
  type ServerContext,
} from './platform/ios.notification-actions.js';

const g = globalThis as {
  __LAIKA_HEADLESS__?: boolean;
  __laikaNotificationRequest?: (
    userInfo: string,
    actionId: string,
    servers: string,
  ) => string | null;
};

// For Swift when the app is not running: a background button on a prompt's
// notification (Later, Not now, Approve, Deny), as the request to send (`AppDelegate.swift` evaluates this
// bundle headless, with `__LAIKA_HEADLESS__`, and asks).
g.__laikaNotificationRequest = (userInfo, actionId, servers) => {
  try {
    return notificationRequestJson(
      userInfo,
      actionId,
      JSON.parse(servers) as ServerContext,
    );
  } catch {
    return null;
  }
};

// Boot the iOS Native runtime inside JavaScriptCore (`NativeViewBridge.swift`).
if (!g.__LAIKA_HEADLESS__) void mountIosApp();
