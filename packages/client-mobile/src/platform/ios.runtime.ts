// Which iOS runtime are we in — the native iOS shell, or tests?
//
// Probe a module only the Swift shell registers (`NativeModules.Device`).
// Same approach as platform/{auth,kv,push,sse}.ts.

declare const NativeModules:
  | { Device?: { copyToClipboard(text: string, cb: () => void): void } }
  | undefined;

/**
 * True only inside the native iOS shell; false in tests.
 */
export const isNativeShell = (): boolean => {
  try {
    return typeof NativeModules !== 'undefined' && !!NativeModules?.Device;
  } catch {
    /* NativeModules not defined in this runtime */
    return false;
  }
};

/** Convenience inverse: browser or test environment. */
export const isWeb = (): boolean => !isNativeShell();
