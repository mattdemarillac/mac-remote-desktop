// macrd-host: native capture/encode/input helper for the WebRTC fast path.
//
//   macrd-host capture [--display ID] [--fps 60] [--bitrate 6000000] [--max-width 1920] [--cursor 0|1]
//       ScreenCaptureKit -> VideoToolbox hardware H.264 (low-latency rate control, no B-frames).
//       Frames are only produced when the screen changes, so an idle desktop costs ~0 bandwidth.
//       stdout: [u32 BE len][u8 flags(bit0=key)][u64 BE capture-time us][Annex-B access unit]
//       stdin (one command per line): bitrate <bps> | width <px> | fps <n> | keyframe
//   macrd-host input [--display ID]
//       Reads JSON lines on stdin and injects mouse/keyboard/scroll/text through CGEvent.
//       Needs Accessibility permission for the launching process.
//   macrd-host displays    list display ids and sizes
import Foundation
import ScreenCaptureKit
import VideoToolbox
import CoreMedia
import CoreGraphics
import ApplicationServices

func log(_ s: String) { FileHandle.standardError.write((s + "\n").data(using: .utf8)!) }
func nowUs() -> UInt64 { DispatchTime.now().uptimeNanoseconds / 1000 }

var args = Array(CommandLine.arguments.dropFirst())
let mode = args.isEmpty ? "" : args.removeFirst()
func opt(_ name: String, _ def: String) -> String {
    if let i = args.firstIndex(of: "--" + name), i + 1 < args.count { return args[i + 1] }
    return def
}

// MARK: - capture + encode

final class Encoder {
    private var session: VTCompressionSession?
    private var w = 0, h = 0
    var bitrate: Int
    var fps: Int
    private var forceKey = true
    private let q = DispatchQueue(label: "macrd.encode")
    private let outLock = NSLock()
    private var sentSinceKey = 0

    init(bitrate: Int, fps: Int) { self.bitrate = bitrate; self.fps = fps }

    func requestKeyframe() { q.async { self.forceKey = true } }
    func setBitrate(_ b: Int) {
        q.async {
            self.bitrate = b
            guard let s = self.session else { return }
            self.applyRate(s)
        }
    }

    private func applyRate(_ s: VTCompressionSession) {
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_AverageBitRate, value: bitrate as CFNumber)
        // Hard cap: 1.5x the average over any 1 s window keeps bursts (scrolling) off the queue.
        let cap = [Double(bitrate) * 1.5 / 8.0, 1.0] as CFArray
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_DataRateLimits, value: cap)
    }

    private func makeSession(width: Int, height: Int) -> Bool {
        if let s = session { VTCompressionSessionInvalidate(s); session = nil }
        var s: VTCompressionSession?
        let spec = [kVTVideoEncoderSpecification_EnableLowLatencyRateControl: true] as CFDictionary
        let st = VTCompressionSessionCreate(allocator: nil, width: Int32(width), height: Int32(height),
                                            codecType: kCMVideoCodecType_H264, encoderSpecification: spec,
                                            imageBufferAttributes: nil, compressedDataAllocator: nil,
                                            outputCallback: nil, refcon: nil, compressionSessionOut: &s)
        guard st == noErr, let s else { log("encoder create failed: \(st)"); return false }
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_H264_Main_AutoLevel)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_ExpectedFrameRate, value: fps as CFNumber)
        // Keyframes only on demand (join, packet loss, resize): P-frames are far cheaper on a desktop.
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: 100000 as CFNumber)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, value: 3600 as CFNumber)
        applyRate(s)
        VTCompressionSessionPrepareToEncodeFrames(s)
        session = s; w = width; h = height; forceKey = true
        log("encoder \(width)x\(height) @ \(bitrate / 1000) kbps")
        return true
    }

    func encode(_ pb: CVPixelBuffer, capturedAt: UInt64) {
        q.async {
            let pw = CVPixelBufferGetWidth(pb), ph = CVPixelBufferGetHeight(pb)
            if self.session == nil || pw != self.w || ph != self.h {
                guard self.makeSession(width: pw, height: ph) else { return }
            }
            guard let s = self.session else { return }
            var props: CFDictionary?
            if self.forceKey {
                props = [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary
                self.forceKey = false
            }
            let pts = CMTime(value: Int64(capturedAt), timescale: 1_000_000)
            VTCompressionSessionEncodeFrame(s, imageBuffer: pb, presentationTimeStamp: pts, duration: .invalid,
                                            frameProperties: props, infoFlagsOut: nil) { status, _, sb in
                guard status == noErr, let sb, let (au, key) = Encoder.annexB(sb) else { return }
                self.emit(au, key: key, at: capturedAt)
            }
        }
    }

    private func emit(_ au: Data, key: Bool, at: UInt64) {
        var out = Data(capacity: au.count + 13)
        var len = UInt32(au.count + 9).bigEndian
        out.append(Data(bytes: &len, count: 4))
        out.append(key ? 1 : 0)
        var t = at.bigEndian
        out.append(Data(bytes: &t, count: 8))
        out.append(au)
        outLock.lock(); FileHandle.standardOutput.write(out); outLock.unlock()
    }

    static func annexB(_ sb: CMSampleBuffer) -> (Data, Bool)? {
        guard let bb = CMSampleBufferGetDataBuffer(sb), let fd = CMSampleBufferGetFormatDescription(sb) else { return nil }
        let atts = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[CFString: Any]]
        let key = !((atts?.first?[kCMSampleAttachmentKey_NotSync] as? Bool) ?? false)
        let sc: [UInt8] = [0, 0, 0, 1]
        var d = Data()
        if key {
            var n = 0
            CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fd, parameterSetIndex: 0, parameterSetPointerOut: nil,
                parameterSetSizeOut: nil, parameterSetCountOut: &n, nalUnitHeaderLengthOut: nil)
            for i in 0..<n {
                var p: UnsafePointer<UInt8>?; var sz = 0
                CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fd, parameterSetIndex: i, parameterSetPointerOut: &p,
                    parameterSetSizeOut: &sz, parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil)
                if let p { d.append(contentsOf: sc); d.append(p, count: sz) }
            }
        }
        var total = 0; var ptr: UnsafeMutablePointer<CChar>?
        guard CMBlockBufferGetDataPointer(bb, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &total,
                                          dataPointerOut: &ptr) == kCMBlockBufferNoErr, let ptr else { return nil }
        let base = UnsafeRawPointer(ptr)
        var off = 0
        while off + 4 <= total {
            let n = Int(UInt32(bigEndian: base.loadUnaligned(fromByteOffset: off, as: UInt32.self)))
            off += 4
            guard n > 0, off + n <= total else { break }
            d.append(contentsOf: sc); d.append(Data(bytes: base + off, count: n))
            off += n
        }
        return (d, key)
    }
}

final class Capture: NSObject, SCStreamOutput, SCStreamDelegate {
    let enc: Encoder
    var stream: SCStream?
    var cfg = SCStreamConfiguration()
    var aspect = 16.0 / 9.0
    var fps: Int
    init(enc: Encoder, fps: Int) { self.enc = enc; self.fps = fps }

    static func pick(_ id: UInt32?) async throws -> SCDisplay {
        let c = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        guard let d = c.displays.first(where: { id == nil || $0.displayID == id }) else {
            throw NSError(domain: "macrd", code: 1, userInfo: [NSLocalizedDescriptionKey: "no display"])
        }
        return d
    }

    func start(display: SCDisplay, maxWidth: Int, cursor: Bool) async throws {
        aspect = Double(display.width) / Double(display.height)
        cfg.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        cfg.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(fps))
        cfg.showsCursor = cursor
        cfg.queueDepth = 3
        setWidth(maxWidth)
        let s = SCStream(filter: SCContentFilter(display: display, excludingWindows: []), configuration: cfg, delegate: self)
        try s.addStreamOutput(self, type: .screen, sampleHandlerQueue: DispatchQueue(label: "macrd.capture"))
        try await s.startCapture()
        stream = s
        log("capturing display \(display.displayID) \(display.width)x\(display.height) pt")
    }

    func setWidth(_ px: Int) {
        let w = max(320, px) & ~1
        cfg.width = w
        cfg.height = Int((Double(w) / aspect).rounded()) & ~1
    }

    func apply() { stream?.updateConfiguration(cfg) { e in if let e { log("update failed: \(e)") } } }

    func setFps(_ n: Int) {
        fps = max(5, min(120, n))
        cfg.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(fps))
        enc.fps = fps
        apply()
    }

    func stream(_ s: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, sb.isValid, let pb = CMSampleBufferGetImageBuffer(sb) else { return }
        // ScreenCaptureKit also delivers idle/blank status frames; only .complete carries new pixels.
        guard let arr = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let raw = arr.first?[.status] as? Int, SCFrameStatus(rawValue: raw) == .complete else { return }
        enc.encode(pb, capturedAt: nowUs())
    }

    func stream(_ s: SCStream, didStopWithError error: Error) { log("capture stopped: \(error)"); exit(2) }
}

func runCapture() {
    let enc = Encoder(bitrate: Int(opt("bitrate", "6000000")) ?? 6_000_000, fps: Int(opt("fps", "60")) ?? 60)
    let cap = Capture(enc: enc, fps: enc.fps)
    let maxW = Int(opt("max-width", "1920")) ?? 1920
    var width = maxW
    Task {
        do {
            let d = try await Capture.pick(UInt32(opt("display", "")))
            try await cap.start(display: d, maxWidth: maxW, cursor: opt("cursor", "1") == "1")
        } catch { log("capture failed: \(error)"); exit(1) }
    }
    DispatchQueue.global().async {
        while let line = readLine() {
            let p = line.split(separator: " ")
            guard let cmd = p.first else { continue }
            let v = p.count > 1 ? Int(p[1]) : nil
            switch (cmd, v) {
            case ("bitrate", let v?): enc.setBitrate(v)
            case ("width", let v?): if v != width { width = v; cap.setWidth(v); cap.apply() }
            case ("fps", let v?): cap.setFps(v)
            case ("keyframe", _): enc.requestKeyframe()
            default: break
            }
        }
        exit(0)  // parent closed stdin
    }
    RunLoop.main.run()
}

// MARK: - input

let vk: [String: CGKeyCode] = [
    "KeyA": 0, "KeyS": 1, "KeyD": 2, "KeyF": 3, "KeyH": 4, "KeyG": 5, "KeyZ": 6, "KeyX": 7, "KeyC": 8, "KeyV": 9,
    "KeyB": 11, "KeyQ": 12, "KeyW": 13, "KeyE": 14, "KeyR": 15, "KeyY": 16, "KeyT": 17, "Digit1": 18, "Digit2": 19,
    "Digit3": 20, "Digit4": 21, "Digit6": 22, "Digit5": 23, "Equal": 24, "Digit9": 25, "Digit7": 26, "Minus": 27,
    "Digit8": 28, "Digit0": 29, "BracketRight": 30, "KeyO": 31, "KeyU": 32, "BracketLeft": 33, "KeyI": 34, "KeyP": 35,
    "Enter": 36, "KeyL": 37, "KeyJ": 38, "Quote": 39, "KeyK": 40, "Semicolon": 41, "Backslash": 42, "Comma": 43,
    "Slash": 44, "KeyN": 45, "KeyM": 46, "Period": 47, "Tab": 48, "Space": 49, "Backquote": 50, "Backspace": 51,
    "Escape": 53, "MetaRight": 54, "MetaLeft": 55, "ShiftLeft": 56, "CapsLock": 57, "AltLeft": 58, "ControlLeft": 59,
    "ShiftRight": 60, "AltRight": 61, "ControlRight": 62, "F5": 96, "F6": 97, "F7": 98, "F3": 99, "F8": 100,
    "F9": 101, "F11": 103, "F10": 109, "F12": 111, "Home": 115, "PageUp": 116, "Delete": 117, "F4": 118, "End": 119,
    "F2": 120, "PageDown": 121, "F1": 122, "ArrowLeft": 123, "ArrowRight": 124, "ArrowDown": 125, "ArrowUp": 126,
]
let modFlag: [String: CGEventFlags] = [
    "ShiftLeft": .maskShift, "ShiftRight": .maskShift, "ControlLeft": .maskControl, "ControlRight": .maskControl,
    "AltLeft": .maskAlternate, "AltRight": .maskAlternate, "MetaLeft": .maskCommand, "MetaRight": .maskCommand,
]

func runInput() {
    if !AXIsProcessTrusted() { log("WARNING: Accessibility not granted: macOS will silently drop every click and key") }
    let id = UInt32(opt("display", "")) ?? CGMainDisplayID()
    let src = CGEventSource(stateID: .hidSystemState)
    var flags = CGEventFlags()
    var down: Set<Int> = []
    var lastClick = (t: 0.0, x: 0.0, y: 0.0, n: 0)
    func pt(_ o: [String: Any]) -> CGPoint {
        let b = CGDisplayBounds(id)
        let x = min(max((o["x"] as? Double) ?? 0, 0), 1), y = min(max((o["y"] as? Double) ?? 0, 0), 1)
        return CGPoint(x: b.origin.x + x * (b.width - 1), y: b.origin.y + y * (b.height - 1))
    }
    func btn(_ b: Int) -> CGMouseButton { b == 2 ? .right : (b == 1 ? .center : .left) }
    func mouseType(_ b: Int, _ phase: String) -> CGEventType {
        switch (b, phase) {
        case (2, "d"): return .rightMouseDown
        case (2, "u"): return .rightMouseUp
        case (2, _): return .rightMouseDragged
        case (0, "d"): return .leftMouseDown
        case (0, "u"): return .leftMouseUp
        case (0, _): return .leftMouseDragged
        case (_, "d"): return .otherMouseDown
        case (_, "u"): return .otherMouseUp
        default: return .otherMouseDragged
        }
    }
    func post(_ e: CGEvent?) { e?.flags = flags; e?.post(tap: .cghidEventTap) }

    while let line = readLine() {
        guard let data = line.data(using: .utf8), let o = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let t = o["t"] as? String else { continue }
        switch t {
        case "m":
            let p = pt(o)
            if let b = down.first { post(CGEvent(mouseEventSource: src, mouseType: mouseType(b, "m"), mouseCursorPosition: p, mouseButton: btn(b))) }
            else { post(CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: .left)) }
        case "d", "u":
            let b = (o["b"] as? Int) ?? 0, p = pt(o)
            let e = CGEvent(mouseEventSource: src, mouseType: mouseType(b, t), mouseCursorPosition: p, mouseButton: btn(b))
            if t == "d" {
                let now = Date().timeIntervalSince1970
                let near = abs(lastClick.x - p.x) < 6 && abs(lastClick.y - p.y) < 6
                lastClick.n = (now - lastClick.t < 0.45 && near) ? lastClick.n + 1 : 1
                lastClick.t = now; lastClick.x = p.x; lastClick.y = p.y
                down.insert(b)
            } else { down.remove(b) }
            e?.setIntegerValueField(.mouseEventClickState, value: Int64(lastClick.n))
            post(e)
        case "s":
            let dx = Int32((o["dx"] as? Double) ?? 0), dy = Int32((o["dy"] as? Double) ?? 0)
            post(CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0))
        case "k":
            guard let c = o["c"] as? String, let code = vk[c] else { continue }
            let isDown = ((o["d"] as? Int) ?? 1) == 1
            if let f = modFlag[c] { if isDown { flags.insert(f) } else { flags.remove(f) } }
            post(CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: isDown))
        case "c":  // text from the iPad software keyboard / IME / paste: typed as unicode, layout independent
            guard let s = o["s"] as? String else { continue }
            let u = Array(s.utf16)
            for dn in [true, false] {
                let e = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: dn)
                e?.keyboardSetUnicodeString(stringLength: u.count, unicodeString: u)
                post(e)
            }
        default: break
        }
    }
}

switch mode {
case "check":  // JSON for the server/UI: can this process inject input / record the screen?
    print("{\"accessibility\":\(AXIsProcessTrusted()),\"screen\":\(CGPreflightScreenCaptureAccess())}")
case "trust":  // pops the macOS "would like to control this computer" prompt for the launching app
    let o = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
    print(AXIsProcessTrustedWithOptions(o) ? "trusted" : "prompted: approve it in System Settings > Privacy & Security > Accessibility")
case "capture": runCapture()
case "input": runInput()
case "displays":
    var n: UInt32 = 0; var ids = [CGDirectDisplayID](repeating: 0, count: 8)
    CGGetActiveDisplayList(8, &ids, &n)
    for i in 0..<Int(n) { let b = CGDisplayBounds(ids[i]); print(ids[i], Int(b.width), Int(b.height), CGDisplayIsMain(ids[i]) != 0 ? "main" : "") }
default:
    log("usage: macrd-host capture|input|displays [options]"); exit(64)
}
