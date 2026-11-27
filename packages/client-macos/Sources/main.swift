import AppKit

// Entry point. There is no nib and no Xcode project — `bin/macos-app` compiles
// these sources with swiftc and assembles the .app by hand — so the activation
// policy and the main menu are both set up in code (see AppDelegate).
MainActor.assumeIsolated {
    let application = NSApplication.shared
    let delegate = AppDelegate()
    application.delegate = delegate
    application.setActivationPolicy(.regular)
    application.run()
}
