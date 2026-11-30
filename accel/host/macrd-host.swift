// macrd-host: native capture/encode/input helper for the WebRTC fast path.
//
//   macrd-host capture [--display ID] [--fps 60] [--bitrate 6000000] [--max-width 1920] [--cursor 0|1]
//       ScreenCaptureKit -> VideoToolbox hardware H.264 (low-latency rate control, no B-frames).
//       Frames are only produced when the screen changes, so an idle desktop costs ~0 bandwidth.
//       stdout: [u32 BE len][u8 flags(bit0=key)][u64 BE capture-time us][Annex-B access unit]
//       stdin (one command per line): bitrate <bps> | width <px> | fps <n> | keyframe | refine <bps, 0=off>
//       --screen-width N   make the Mac's screen "look like" N points wide (bigger text) for as long as this process lives.
//                          Applied "for app only": macOS puts the old size back when the process exits, even if it is killed.
//       --audio 1          also capture the Mac's system sound, Opus-encoded (frame flag bit1 = audio).
//   macrd-host audio-out [--device NAME] [--dump FILE]
//       stdin: [u16 BE len][Opus packet] ... decoded and played to the output device whose name contains NAME
//       (default "BlackHole", a virtual device meeting apps can pick as their microphone). Exits 3 if no such device.
//   macrd-host devices     JSON list of audio output devices
//   macrd-host clip-guard [--pasteboard NAME] [--poll MS]
//       Keeps the Mac clipboard Mac-only while a viewer is connected. With Handoff / Universal Clipboard on, macOS copies what you
//       copied on the iPad onto the Mac clipboard (marked com.apple.is-remote-clipboard). This puts back what was last copied on the
//       Mac (or clears the clipboard if there was nothing), so Cmd+V pastes Mac content. Exits when stdin closes.
//   macrd-host clip-get|clip-set [--pasteboard NAME] [--text T] [--remote]   inspect / write a clipboard (tests use a private NAME)
//   macrd-host selftest    Opus encode/decode round trip on a generated tone (no hardware, no permissions); prints JSON, exit 1 on failure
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
import AudioToolbox
import AVFoundation
import CoreAudio
import AppKit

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
    // Refine when still: once the picture stops changing, re-encode the last frame as one high-quality keyframe, so
    // text goes crisp instead of staying at the softness the rate limit forced while things were moving.
    var refineBitrate = 0
    private var lastFrame: CVPixelBuffer?
    private var refining = false

    init(bitrate: Int, fps: Int) { self.bitrate = bitrate; self.fps = fps }

    func setRefine(_ bps: Int) { q.async { self.refineBitrate = bps; if bps == 0 { } } }

    // The capture keeps delivering frames even when nothing changes, so "still" means a run of near-empty frames.
    private var quietRun = 0
    private var refinedSinceChange = false
    private var lastRefineAt: UInt64 = 0
    private func noteFrame(size: Int) {
        if size > 1500 { quietRun = 0; refinedSinceChange = false; return }
        quietRun += 1
        // At most one refine every 2 s, so a blinking cursor or clock cannot turn this into a stream of big keyframes.
        if quietRun >= 8 && !refinedSinceChange && refineBitrate > 0 && nowUs() - lastRefineAt > 2_000_000 { refinedSinceChange = true; lastRefineAt = nowUs(); refine() }
    }

    private func refine() {
        guard let s = session, let pb = lastFrame, refineBitrate > 0, !refining else { return }
        refining = true
        let boost = max(refineBitrate, bitrate)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_AverageBitRate, value: boost as CFNumber)
        VTSessionSetProperty(s, key: kVTCompressionPropertyKey_DataRateLimits, value: [Double(boost) * 2.0 / 8.0, 1.0] as CFArray)
        let at = nowUs()
        VTCompressionSessionEncodeFrame(s, imageBuffer: pb, presentationTimeStamp: CMTime(value: Int64(at), timescale: 1_000_000),
                                        duration: .invalid, frameProperties: [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary,
                                        infoFlagsOut: nil) { status, _, sb in
            if status == noErr, let sb, let (au, key) = Encoder.annexB(sb) {
                if self.debugRefine { log("refine keyframe \(au.count / 1024) KiB") }
                self.emit(au, key: key, at: at)
            }
            self.q.async { self.refining = false; if let s2 = self.session { self.applyRate(s2) } }
        }
    }
    var debugRefine = false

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
            self.lastFrame = pb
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
                let n = au.count
                self.q.async { if !self.refining { self.noteFrame(size: n) } }
            }
        }
    }

    func emit(_ au: Data, key: Bool, at: UInt64, audio: Bool = false) {
        var out = Data(capacity: au.count + 13)
        var len = UInt32(au.count + 9).bigEndian
        out.append(Data(bytes: &len, count: 4))
        out.append((key ? 1 : 0) | (audio ? 2 : 0))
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


// MARK: - audio (Opus through the system AudioConverter, no extra libraries)

var debugDec = CommandLine.arguments.contains("--debug-dec")
final class OpusCodec {
    static var pcm = AudioStreamBasicDescription(mSampleRate: 48000, mFormatID: kAudioFormatLinearPCM,
        mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked, mBytesPerPacket: 8, mFramesPerPacket: 1,
        mBytesPerFrame: 8, mChannelsPerFrame: 2, mBitsPerChannel: 32, mReserved: 0)
    static var opus = AudioStreamBasicDescription(mSampleRate: 48000, mFormatID: kAudioFormatOpus, mFormatFlags: 0,
        mBytesPerPacket: 0, mFramesPerPacket: 960, mBytesPerFrame: 0, mChannelsPerFrame: 2, mBitsPerChannel: 0, mReserved: 0)
    static let frames = 960  // 20 ms at 48 kHz
    static let noMoreInput: OSStatus = 1

    private var conv: AudioConverterRef?
    private let pcmIn = UnsafeMutablePointer<Float>.allocate(capacity: OpusCodec.frames * 2)
    private let pktIn = UnsafeMutablePointer<UInt8>.allocate(capacity: 4000)
    private let descIn = UnsafeMutablePointer<AudioStreamPacketDescription>.allocate(capacity: 1)
    private var pktLen = 0
    private var fed = false
    private let encoding: Bool

    init?(encode: Bool, bitrate: Int = 64000) {
        encoding = encode
        let ok = encode ? AudioConverterNew(&OpusCodec.pcm, &OpusCodec.opus, &conv) : AudioConverterNew(&OpusCodec.opus, &OpusCodec.pcm, &conv)
        guard ok == noErr, let c = conv else { return nil }
        if encode { var br = UInt32(bitrate); AudioConverterSetProperty(c, kAudioConverterEncodeBitRate, 4, &br) }
    }

    private static let feed: AudioConverterComplexInputDataProc = { _, n, data, desc, user in
        let me = Unmanaged<OpusCodec>.fromOpaque(user!).takeUnretainedValue()
        if me.fed { n.pointee = 0; return OpusCodec.noMoreInput }  // an error status, not 0 packets: 0 would mean end of stream
        me.fed = true
        n.pointee = me.encoding ? UInt32(OpusCodec.frames) : 1
        data.pointee.mNumberBuffers = 1
        data.pointee.mBuffers.mNumberChannels = 2
        if me.encoding {
            data.pointee.mBuffers.mData = UnsafeMutableRawPointer(me.pcmIn)
            data.pointee.mBuffers.mDataByteSize = UInt32(OpusCodec.frames * 8)
        } else {
            data.pointee.mBuffers.mData = UnsafeMutableRawPointer(me.pktIn)
            data.pointee.mBuffers.mDataByteSize = UInt32(me.pktLen)
            me.descIn.pointee = AudioStreamPacketDescription(mStartOffset: 0, mVariableFramesInPacket: 0, mDataByteSize: UInt32(me.pktLen))
            desc?.pointee = me.descIn
        }
        return noErr
    }

    /// 960 interleaved stereo frames in, one Opus packet out.
    func encode(_ samples: UnsafePointer<Float>) -> Data? {
        guard let c = conv else { return nil }
        pcmIn.update(from: samples, count: OpusCodec.frames * 2)
        fed = false
        var out = [UInt8](repeating: 0, count: 1500)
        var n: UInt32 = 1
        var desc = AudioStreamPacketDescription()
        var size = 0
        let st = out.withUnsafeMutableBytes { raw -> OSStatus in
            var abl = AudioBufferList(mNumberBuffers: 1, mBuffers: AudioBuffer(mNumberChannels: 2, mDataByteSize: 1500, mData: raw.baseAddress))
            let r = AudioConverterFillComplexBuffer(c, OpusCodec.feed, Unmanaged.passUnretained(self).toOpaque(), &n, &abl, &desc)
            size = Int(abl.mBuffers.mDataByteSize)
            return r
        }
        return (st == noErr || st == OpusCodec.noMoreInput) && n > 0 && size > 0 ? Data(out[0..<size]) : nil
    }

    /// One Opus packet in, 960 interleaved stereo frames out.
    func decode(_ packet: Data) -> [Float]? {
        guard let c = conv, packet.count > 0, packet.count <= 4000 else { return nil }
        packet.copyBytes(to: pktIn, count: packet.count); pktLen = packet.count; fed = false
        var out = [Float](repeating: 0, count: OpusCodec.frames * 2)
        var n = UInt32(OpusCodec.frames)
        let st = out.withUnsafeMutableBytes { raw -> OSStatus in
            var abl = AudioBufferList(mNumberBuffers: 1, mBuffers: AudioBuffer(mNumberChannels: 2, mDataByteSize: UInt32(OpusCodec.frames * 8), mData: raw.baseAddress))
            return AudioConverterFillComplexBuffer(c, OpusCodec.feed, Unmanaged.passUnretained(self).toOpaque(), &n, &abl, nil)
        }
        if debugDec { log("dec st=\(st) n=\(n) len=\(packet.count)") }
        return (st == noErr || st == OpusCodec.noMoreInput) && n > 0 ? Array(out[0..<(Int(n) * 2)]) : nil
    }
}

func outputDevices() -> [(id: AudioDeviceID, name: String)] {
    var addr = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDevices, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size) == noErr else { return [] }
    var ids = [AudioDeviceID](repeating: 0, count: Int(size) / MemoryLayout<AudioDeviceID>.size)
    guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &ids) == noErr else { return [] }
    var res: [(AudioDeviceID, String)] = []
    for id in ids {
        var sa = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreams, mScope: kAudioObjectPropertyScopeOutput, mElement: kAudioObjectPropertyElementMain)
        var ssz: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(id, &sa, 0, nil, &ssz) == noErr, ssz > 0 else { continue }
        var na = AudioObjectPropertyAddress(mSelector: kAudioObjectPropertyName, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        var name: Unmanaged<CFString>?; var nsz = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        guard AudioObjectGetPropertyData(id, &na, 0, nil, &nsz, &name) == noErr, let n = name?.takeRetainedValue() else { continue }
        res.append((id, n as String))
    }
    return res
}

/// Encode one second of a 1 kHz stereo tone to Opus and decode it again: checks the codec path without any hardware.
func runSelfTest() {
    guard let enc = OpusCodec(encode: true), let dec = OpusCodec(encode: false) else { print("{\"ok\":false,\"error\":\"opus codec unavailable\"}"); exit(1) }
    let total = 50, n = OpusCodec.frames
    var bytes = 0, out: [Float] = []
    for p in 0..<total {
        var pcm = [Float](repeating: 0, count: n * 2)
        for i in 0..<n { let v = Float(0.5 * sin(2.0 * Double.pi * 1000.0 * Double(p * n + i) / 48000.0)); pcm[i * 2] = v; pcm[i * 2 + 1] = v }
        guard let pkt = pcm.withUnsafeBufferPointer({ enc.encode($0.baseAddress!) }) else { print("{\"ok\":false,\"error\":\"encode failed at \(p)\"}"); exit(1) }
        bytes += pkt.count
        guard let back = dec.decode(pkt) else { print("{\"ok\":false,\"error\":\"decode failed at \(p)\"}"); exit(1) }
        out.append(contentsOf: back)
    }
    // look at the second half, after the codec has settled: zero crossings give the frequency, RMS gives the level
    let half = Array(out[(out.count / 2)...]).enumerated().filter { $0.offset % 2 == 0 }.map { $0.element }
    var crossings = 0
    for i in 1..<half.count where (half[i - 1] < 0) != (half[i] < 0) { crossings += 1 }
    let freq = Double(crossings) / 2.0 / (Double(half.count) / 48000.0)
    let rms = (half.reduce(0) { $0 + Double($1 * $1) } / Double(half.count)).squareRoot()
    let ok = abs(freq - 1000) < 40 && rms > 0.25 && rms < 0.45
    print("{\"ok\":\(ok),\"packets\":\(total),\"avgBytes\":\(bytes / total),\"freq\":\(Int(freq)),\"rms\":\(String(format: "%.3f", rms))}")
    exit(ok ? 0 : 1)
}


// MARK: - clipboard guard (keep Universal Clipboard from putting iPad content on the Mac clipboard)

let remoteClipboardType = NSPasteboard.PasteboardType("com.apple.is-remote-clipboard")
func pasteboard(named n: String) -> NSPasteboard { n.isEmpty ? NSPasteboard.general : NSPasteboard(name: NSPasteboard.Name(n)) }
func isRemoteClipboard(_ pb: NSPasteboard) -> Bool { (pb.types ?? []).contains(remoteClipboardType) }

typealias PasteboardSnapshot = [[(NSPasteboard.PasteboardType, Data)]]
/// Every item and type on the clipboard (nil if it is empty or unreasonably large).
func snapshot(_ pb: NSPasteboard) -> PasteboardSnapshot? {
    var total = 0
    let items: PasteboardSnapshot = (pb.pasteboardItems ?? []).map { item in
        item.types.compactMap { t in
            guard t != remoteClipboardType, let d = item.data(forType: t) else { return nil }
            total += d.count; return (t, d)
        }
    }.filter { !$0.isEmpty }
    return items.isEmpty || total > 20_000_000 ? nil : items
}
func restore(_ snap: PasteboardSnapshot, to pb: NSPasteboard) {
    pb.clearContents()
    pb.writeObjects(snap.map { entries in let i = NSPasteboardItem(); for (t, d) in entries { i.setData(d, forType: t) }; return i })
}

func runClipGuard() {
    let pb = pasteboard(named: opt("pasteboard", ""))
    let interval = (Double(opt("poll", "100")) ?? 100) / 1000
    var lastLocal: PasteboardSnapshot?
    var seen = -1
    func check() {
        guard pb.changeCount != seen else { return }
        if isRemoteClipboard(pb) {
            if let l = lastLocal { restore(l, to: pb); log("clipboard guard: ignored iPad clipboard, kept the Mac's own") }
            else { pb.clearContents(); log("clipboard guard: ignored iPad clipboard (the Mac had nothing of its own)") }
        } else { lastLocal = snapshot(pb) ?? lastLocal }
        seen = pb.changeCount
    }
    check()
    log("clipboard guard on")
    let t = Timer(timeInterval: interval, repeats: true) { _ in check() }
    RunLoop.main.add(t, forMode: .common)
    DispatchQueue.global().async { while readLine() != nil {}; exit(0) }  // parent closed stdin
    RunLoop.main.run()
}

func runClipGet() {
    let pb = pasteboard(named: opt("pasteboard", ""))
    let text = (pb.string(forType: .string) ?? "").replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"").replacingOccurrences(of: "\n", with: "\\n")
    print("{\"remote\":\(isRemoteClipboard(pb)),\"text\":\"\(text)\",\"changeCount\":\(pb.changeCount)}")
}

func runClipSet() {
    let pb = pasteboard(named: opt("pasteboard", ""))
    if args.contains("--release") { pb.releaseGlobally(); return }  // drop a private test clipboard
    let i = NSPasteboardItem()
    i.setString(opt("text", ""), forType: .string)
    if args.contains("--remote") { i.setData(Data(), forType: remoteClipboardType) }
    pb.clearContents(); pb.writeObjects([i])
}

func runDevices() {
    let names = outputDevices().map { "\"\($0.name)\"" }.joined(separator: ",")
    print("{\"outputs\":[\(names)]}")
}

/// Plays Opus packets from stdin to a chosen output device (the virtual microphone a meeting app listens to).
func runAudioOut() {
    guard let dec = OpusCodec(encode: false) else { log("opus decoder unavailable"); exit(2) }
    let dump = opt("dump", "")
    let want = opt("device", "BlackHole").lowercased()
    var engine: AVAudioEngine?, player: AVAudioPlayerNode?
    let fmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 48000, channels: 2, interleaved: false)!
    if dump.isEmpty {
        guard let dev = outputDevices().first(where: { $0.name.lowercased().contains(want) }) else {
            log("no audio output device named like \"\(want)\""); exit(3)
        }
        let e = AVAudioEngine(), p = AVAudioPlayerNode()
        e.attach(p); e.connect(p, to: e.mainMixerNode, format: fmt)
        do { try e.outputNode.auAudioUnit.setDeviceID(dev.id); try e.start() } catch { log("audio start failed: \(error)"); exit(4) }
        p.play(); engine = e; player = p
        log("microphone audio goes to \"\(dev.name)\"")
    }
    var pending = 0; let lock = NSLock()
    let out = dump.isEmpty ? nil : FileHandle(forWritingAtPath: { FileManager.default.createFile(atPath: dump, contents: nil); return dump }())
    let inp = FileHandle.standardInput
    func readExactly(_ n: Int) -> Data? {
        var d = Data()
        while d.count < n { let c = inp.readData(ofLength: n - d.count); if c.isEmpty { return nil }; d.append(c) }
        return d
    }
    while let h = readExactly(2) {
        let len = Int(h[0]) << 8 | Int(h[1])
        guard let pkt = readExactly(len), let pcm = dec.decode(pkt) else { continue }
        if let out { out.write(pcm.withUnsafeBufferPointer { Data(buffer: $0) }); continue }
        lock.lock(); let busy = pending >= 8; if !busy { pending += 1 }; lock.unlock()  // more than 160 ms queued: drop, stay live
        if busy { continue }
        let nf = pcm.count / 2
        let b = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: AVAudioFrameCount(nf))!
        b.frameLength = AVAudioFrameCount(nf)
        for i in 0..<nf { b.floatChannelData![0][i] = pcm[i * 2]; b.floatChannelData![1][i] = pcm[i * 2 + 1] }
        player!.scheduleBuffer(b) { lock.lock(); pending -= 1; lock.unlock() }
    }
    _ = engine
    exit(0)
}

final class Capture: NSObject, SCStreamOutput, SCStreamDelegate {
    let enc: Encoder
    var stream: SCStream?
    var cfg = SCStreamConfiguration()
    var aspect = 16.0 / 9.0
    var fps: Int
    var audioEnc: OpusCodec?
    private var acc: [Float] = []
    private let pcmDump = opt("dump-pcm", "").isEmpty ? nil : FileHandle(forWritingAtPath: { FileManager.default.createFile(atPath: opt("dump-pcm", ""), contents: nil); return opt("dump-pcm", "") }())
    private let audioQueue = DispatchQueue(label: "macrd.audio")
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
        if audioEnc != nil { cfg.capturesAudio = true; cfg.sampleRate = 48000; cfg.channelCount = 2; cfg.excludesCurrentProcessAudio = true }
        setWidth(maxWidth)
        let s = SCStream(filter: SCContentFilter(display: display, excludingWindows: []), configuration: cfg, delegate: self)
        try s.addStreamOutput(self, type: .screen, sampleHandlerQueue: DispatchQueue(label: "macrd.capture"))
        if audioEnc != nil { try s.addStreamOutput(self, type: .audio, sampleHandlerQueue: audioQueue) }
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

    private func handleAudio(_ sb: CMSampleBuffer) {
        guard sb.isValid, let enc = audioEnc, let fd = sb.formatDescription, let asbd = fd.audioStreamBasicDescription else { return }
        let frames = CMSampleBufferGetNumSamples(sb)
        if debugDec { log("audio buffer \(frames) frames at \(nowUs() / 1000) ms") }
        let planar = asbd.mFormatFlags & kAudioFormatFlagIsNonInterleaved != 0
        let ch = Int(asbd.mChannelsPerFrame)
        try? sb.withAudioBufferList { abl, _ in
            let bufs = abl
            for i in 0..<frames {
                var l: Float = 0, r: Float = 0
                if planar {
                    l = bufs[0].mData!.assumingMemoryBound(to: Float.self)[i]
                    r = bufs.count > 1 ? bufs[1].mData!.assumingMemoryBound(to: Float.self)[i] : l
                } else {
                    let p = bufs[0].mData!.assumingMemoryBound(to: Float.self)
                    l = p[i * ch]; r = ch > 1 ? p[i * ch + 1] : l
                }
                acc.append(l); acc.append(r)
            }
        }
        let n = OpusCodec.frames * 2
        while acc.count >= n {
            if let d = pcmDump { d.write(acc.withUnsafeBufferPointer { Data(buffer: UnsafeBufferPointer(start: $0.baseAddress, count: n)) }) }
            let pkt = acc.withUnsafeBufferPointer { enc.encode($0.baseAddress!) }
            acc.removeFirst(n)
            if let pkt { self.enc.emit(pkt, key: false, at: nowUs(), audio: true) }
        }
    }

    func stream(_ s: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {
        if type == .audio { handleAudio(sb); return }
        guard type == .screen, sb.isValid, let pb = CMSampleBufferGetImageBuffer(sb) else { return }
        // ScreenCaptureKit also delivers idle/blank status frames; only .complete carries new pixels.
        guard let arr = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let raw = arr.first?[.status] as? Int, SCFrameStatus(rawValue: raw) == .complete else { return }
        enc.encode(pb, capturedAt: nowUs())
    }

    func stream(_ s: SCStream, didStopWithError error: Error) { log("capture stopped: \(error)"); exit(2) }
}

// Switch the display to the sharp (HiDPI) mode that looks like `points` wide. Reverts automatically when we exit.
func applyScreenWidth(_ id: UInt32, points: Int) {
    guard points > 0, let cur = CGDisplayCopyDisplayMode(id) else { return }
    if cur.width == points { return }
    let opts = [kCGDisplayShowDuplicateLowResolutionModes: true] as CFDictionary
    let all = (CGDisplayCopyAllDisplayModes(id, opts) as? [CGDisplayMode]) ?? []
    let aspect = Double(cur.width) / Double(cur.height)
    let pick = all.filter { $0.width == points && $0.pixelWidth > $0.width && abs(Double($0.width) / Double($0.height) - aspect) < 0.02 && $0.refreshRate <= cur.refreshRate + 0.5 }
        .max { $0.refreshRate < $1.refreshRate }
    guard let mode = pick else { log("no sharp screen mode that looks like \(points) wide; leaving the screen as it is"); return }
    var c: CGDisplayConfigRef?
    guard CGBeginDisplayConfiguration(&c) == .success, let c else { return }
    CGConfigureDisplayWithDisplayMode(c, id, mode, nil)
    if CGCompleteDisplayConfiguration(c, .forAppOnly) == .success {
        log("screen now looks like \(mode.width)x\(mode.height) (was \(cur.width)x\(cur.height)); restored when this process exits")
        Thread.sleep(forTimeInterval: 0.8)  // let the display settle before capture reads its size
    } else { log("could not change the screen size") }
}

func runCapture() {
    let enc = Encoder(bitrate: Int(opt("bitrate", "6000000")) ?? 6_000_000, fps: Int(opt("fps", "60")) ?? 60)
    let cap = Capture(enc: enc, fps: enc.fps)
    if opt("audio", "0") == "1" { cap.audioEnc = OpusCodec(encode: true) }
    enc.debugRefine = opt("debug", "0") == "1"
    enc.setRefine(Int(opt("refine", "0")) ?? 0)
    let maxW = Int(opt("max-width", "1920")) ?? 1920
    var width = maxW
    Task {
        do {
            applyScreenWidth(UInt32(opt("display", "")) ?? CGMainDisplayID(), points: Int(opt("screen-width", "0")) ?? 0)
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
            case ("refine", let v?): enc.setRefine(v)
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
case "audio-out": runAudioOut()
case "devices": runDevices()
case "selftest": runSelfTest()
case "clip-guard": runClipGuard()
case "clip-get": runClipGet()
case "clip-set": runClipSet()
case "displays":
    var n: UInt32 = 0; var ids = [CGDirectDisplayID](repeating: 0, count: 8)
    CGGetActiveDisplayList(8, &ids, &n)
    for i in 0..<Int(n) { let b = CGDisplayBounds(ids[i]); print(ids[i], Int(b.width), Int(b.height), CGDisplayIsMain(ids[i]) != 0 ? "main" : "") }
default:
    log("usage: macrd-host capture|input|audio-out|clip-guard|devices|displays|check|trust|selftest [options]"); exit(64)
}
