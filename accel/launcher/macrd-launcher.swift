// MacRD.app launcher: a stable app identity for macOS privacy permissions.
// macOS ties Screen Recording / Accessibility to the "responsible" app of a process tree. Under launchd that
// would be the bare `node` binary, whose path changes on every Homebrew upgrade. This tiny app stays alive,
// spawns node as its child, and so owns the permissions: grant "MacRD" once and it survives upgrades.
import Foundation
import ApplicationServices
import CoreGraphics

let env = ProcessInfo.processInfo.environment
let node = env["MACRD_NODE"] ?? "/opt/homebrew/bin/node"
guard let server = env["MACRD_SERVER"] ?? CommandLine.arguments.dropFirst().first else {
    FileHandle.standardError.write("usage: macrd-launcher <server.mjs>\n".data(using: .utf8)!); exit(64)
}
// Register with the privacy panes (shows the macOS prompt) if not yet allowed.
if !AXIsProcessTrusted() {
    _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
}
if !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }

var child: pid_t = 0
var argv: [UnsafeMutablePointer<CChar>?] = [strdup(node), strdup(server), nil]
guard posix_spawn(&child, node, nil, nil, &argv, environ) == 0 else { print("cannot start \(node)"); exit(1) }
for sig in [SIGTERM, SIGINT, SIGHUP] { signal(sig) { s in kill(child, s) } }
var status: Int32 = 0
while waitpid(child, &status, 0) < 0 && errno == EINTR {}
exit((status & 0x7f) == 0 ? (status >> 8) & 0xff : 1)
