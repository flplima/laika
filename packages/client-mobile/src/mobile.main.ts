import './platform/ios.polyfills.js';
import { mountIosApp } from './mobile.app.js';

// Boot the iOS Native runtime inside JavaScriptCore (`NativeViewBridge.swift`).
void mountIosApp();
