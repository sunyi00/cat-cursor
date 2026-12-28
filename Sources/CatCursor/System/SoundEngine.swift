import Foundation
import AVFoundation
import QuartzCore
import CatCursorCore

/// Audio engine playing the original cat-cursor-xi.vercel.app MP3 recordings via `AVAudioEngine`,
/// matching the site's exact coat pitch scaling, non-repeating meow/mew selection, loop boundaries,
/// state transition cues (`rub`/`drop`/`fall`), and smooth fade-in / fade-out envelopes.
@MainActor
public final class SoundEngine {
    public enum SoundID: String, CaseIterable, Sendable {
        case meow1, meow2, meow3, meow4
        case mew1, mew2
        case pat, pats
        case rub, drop, fall
        case roll, purr, sleep

        /// Exact loop `(startSec, durationSec)` from `JV.loops` in `cat-cursor-xi.vercel.app`.
        var loopWindow: (start: Double, duration: Double)? {
            switch self {
            case .roll: return (0.1, 0.46)
            case .purr: return (0.1, 8.03263)
            case .sleep: return (0.1, 5.37363)
            default: return nil
            }
        }
    }

    private final class OneShotVoice {
        let player = AVAudioPlayerNode()
        let varispeed = AVAudioUnitVarispeed()
    }

    private final class LoopChannel {
        let sound: SoundID
        let player = AVAudioPlayerNode()
        let varispeed = AVAudioUnitVarispeed()
        var isPlaying = false
        var currentGain: Float = 0
        var targetGain: Float = 0
        var fadeDuration: Double = 0.2

        init(sound: SoundID) {
            self.sound = sound
        }
    }

    public var enabled: Bool = true {
        didSet {
            if !enabled {
                fadeOutAllLoops(immediate: true)
                stopFallVoice()
            }
        }
    }

    public var masterVolume: Float = 0.65 {
        didSet {
            engine.mainMixerNode.outputVolume = min(max(masterVolume, 0), 1)
        }
    }

    public var coat: CatCoat = .black

    private let engine = AVAudioEngine()
    private let sampleRate: Double = 44_100
    private lazy var pcmFormat = AVAudioFormat(standardFormatWithSampleRate: sampleRate, channels: 1)!
    private var isEngineStarted = false

    private var buffers: [SoundID: AVAudioPCMBuffer] = [:]
    private var loopBuffers: [SoundID: AVAudioPCMBuffer] = [:]

    private var oneShotVoices: [OneShotVoice] = []
    private var nextVoiceIndex = 0
    private let fallVoice = OneShotVoice()
    private var loopChannels: [SoundID: LoopChannel] = [:]

    // Original site playback state (`mV` in `ui.js`)
    private var lastGroupPlayTime: [String: CFTimeInterval] = [:]
    private var meowCursor: Int = 0
    private var lastSyncedClip: CatClip?
    private var sleepEnteredAt: CFTimeInterval = -1e9
    private var purrPreviewStopWork: DispatchWorkItem?

    public init() {
        for _ in 0..<6 {
            let voice = OneShotVoice()
            attachVoice(voice)
            oneShotVoices.append(voice)
        }
        attachVoice(fallVoice)

        for loopID in [SoundID.purr, .roll, .sleep] {
            let ch = LoopChannel(sound: loopID)
            engine.attach(ch.player)
            engine.attach(ch.varispeed)
            engine.connect(ch.player, to: ch.varispeed, format: pcmFormat)
            engine.connect(ch.varispeed, to: engine.mainMixerNode, format: pcmFormat)
            ch.player.volume = 0
            loopChannels[loopID] = ch
        }

        engine.mainMixerNode.outputVolume = masterVolume
        loadAllAssets()
    }

    /// Number of successfully decoded MP3 assets (14 when all bundled sounds are present).
    public var loadedAssetCount: Int {
        buffers.count
    }

    // MARK: - Public Playback API

    /// Plays a discrete one-shot sound cue (clicks, meows, Inspector preview buttons).
    public func play(_ cue: CatSoundCue) {
        guard enabled, masterVolume > 0.01 else { return }
        ensureStarted()
        guard isEngineStarted else { return }

        switch cue {
        case .meow(let pitch):
            // Matches `mV.meow(loud)`: loud -> cycle meow1..4 (gap 0.7s), soft -> mew1..2 (gap 0.35s)
            playMeow(loud: pitch > 0.90)

        case .pawTap(let intensity):
            // Matches `mV.paw(side)`: both paws -> `pats`, single paw -> `pat` (vary 0.16)
            let sound: SoundID = intensity >= 0.95 ? .pats : .pat
            playOneShot(sound, rate: 1.0, vary: 0.16, gain: 1.0, group: sound.rawValue, gap: 0.04)

        case .spinDizzy:
            playFall()

        case .purr:
            // One-shot preview (e.g. Mechanism Inspector button): 2.2s purr preview
            triggerPurrPreview()

        case .rollWhoosh:
            playOneShot(.roll, rate: 1.0, vary: 0.08, gain: 0.85, group: "rollOneShot", gap: 0.25)

        case .wakeStretch:
            let softPool: [SoundID] = [.mew1, .mew2]
            let choice = softPool[Int.random(in: 0..<softPool.count)]
            playOneShot(choice, rate: coatRate(), vary: 0.10, gain: 0.55, group: "wake", gap: 0.4)
        }
    }

    /// Synchronizes continuous loops (`purr`, `roll`, `sleep`) and state-edge transitions (`rub`, `drop`, `fall`)
    /// on every animation frame, mirroring `mV.change(state, prev)` and `mV.frame(state)` from `cat-cursor-xi.vercel.app`.
    public func syncState(clip: CatClip, coat newCoat: CatCoat, dt: Double, active: Bool) {
        self.coat = newCoat

        guard active, enabled, masterVolume > 0.01 else {
            if lastSyncedClip != nil {
                lastSyncedClip = nil
            }
            fadeOutAllLoops(immediate: !enabled)
            stopFallVoice()
            advanceLoopFades(dt: dt)
            return
        }

        let now = CACurrentMediaTime()

        // 1. State transition triggers (`mV.change(O, oA)`)
        if clip != lastSyncedClip {
            let prev = lastSyncedClip
            lastSyncedClip = clip

            let isGrabNow = (clip == .stretch || clip == .drag)
            let wasGrabPrev = (prev == .stretch || prev == .drag)
            if isGrabNow && !wasGrabPrev {
                playOneShot(.rub, rate: 1.0, vary: 0.10, gain: 1.0, group: "rub", gap: 0.06)
            } else if wasGrabPrev && !isGrabNow && clip != .spinAndFall {
                playOneShot(.drop, rate: 1.0, vary: 0.10, gain: 1.0, group: "drop", gap: 0.06)
            }

            if clip == .spinAndFall {
                playFall()
            } else if prev == .spinAndFall {
                stopFallVoice()
            }

            if clip == .sleep {
                sleepEnteredAt = now
            }
        }

        // 2. Continuous loop states (`mV.frame(O)`)
        let rate = coatRate()
        setLoop(.purr, active: clip == .purrAndTurn, rate: rate, fadeIn: 0.35, fadeOut: 0.60)
        setLoop(.roll, active: clip == .roll, rate: 1.0, fadeIn: 0.08, fadeOut: 0.12)
        setLoop(.sleep, active: clip == .sleep && (now - sleepEnteredAt) < 14.0, rate: rate, fadeIn: 1.20, fadeOut: 1.60)

        advanceLoopFades(dt: dt)
    }

    public func stopAll() {
        purrPreviewStopWork?.cancel()
        purrPreviewStopWork = nil
        lastSyncedClip = nil
        for v in oneShotVoices { v.player.stop() }
        fallVoice.player.stop()
        for ch in loopChannels.values {
            ch.player.stop()
            ch.isPlaying = false
            ch.currentGain = 0
            ch.targetGain = 0
            ch.player.volume = 0
        }
        if isEngineStarted {
            engine.stop()
            isEngineStarted = false
        }
    }

    // MARK: - Internal Playback Logic

    private func coatRate() -> Float {
        switch coat {
        case .black: return 1.06
        case .orange: return 0.88
        case .tuxedo: return 1.04
        case .white: return 1.08
        case .gray: return 0.96
        case .dayu: return 1.10
        }
    }

    private func playMeow(loud: Bool) {
        let loudPool: [SoundID] = [.meow1, .meow2, .meow3, .meow4]
        let softPool: [SoundID] = [.mew1, .mew2]
        let chosen: SoundID
        if loud {
            // Exact non-repeating advance: `p = (p + 1 + floor(random * 2)) % len`
            meowCursor = (meowCursor + 1 + Int.random(in: 0...1)) % loudPool.count
            chosen = loudPool[meowCursor]
        } else {
            chosen = softPool[Int.random(in: 0..<softPool.count)]
        }
        playOneShot(
            chosen,
            rate: coatRate(),
            vary: 0.10,
            gain: 1.0,
            group: "meow",
            gap: loud ? 0.70 : 0.35
        )
    }

    private func playFall() {
        guard enabled, masterVolume > 0.01 else { return }
        ensureStarted()
        guard isEngineStarted, let buf = buffers[.fall] else { return }
        let now = CACurrentMediaTime()
        if let prev = lastGroupPlayTime["fall"], now - prev < 0.15 { return }
        lastGroupPlayTime["fall"] = now

        fallVoice.player.stop()
        fallVoice.varispeed.rate = 1.0
        fallVoice.player.volume = 1.0
        fallVoice.player.scheduleBuffer(buf, at: nil, options: [], completionHandler: nil)
        fallVoice.player.play()
    }

    private func stopFallVoice() {
        if fallVoice.player.isPlaying {
            fallVoice.player.stop()
        }
    }

    private func triggerPurrPreview() {
        guard let buf = loopBuffers[.purr] ?? buffers[.purr] else { return }
        purrPreviewStopWork?.cancel()
        let voice = oneShotVoices[nextVoiceIndex]
        nextVoiceIndex = (nextVoiceIndex + 1) % oneShotVoices.count
        voice.player.stop()
        voice.varispeed.rate = coatRate()
        voice.player.volume = 0.9
        voice.player.scheduleBuffer(buf, at: nil, options: [], completionHandler: nil)
        voice.player.play()

        let work = DispatchWorkItem { [weak voice] in
            voice?.player.stop()
        }
        purrPreviewStopWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.4, execute: work)
    }

    private func playOneShot(
        _ id: SoundID,
        rate: Float,
        vary: Float,
        gain: Float,
        group: String,
        gap: Double
    ) {
        guard enabled, masterVolume > 0.01 else { return }
        ensureStarted()
        guard isEngineStarted, let buf = buffers[id] else { return }

        let now = CACurrentMediaTime()
        if let prev = lastGroupPlayTime[group], now - prev < gap {
            return
        }
        lastGroupPlayTime[group] = now

        let jitter = 1.0 + (Float.random(in: 0...1) - 0.5) * vary
        let voice = oneShotVoices[nextVoiceIndex]
        nextVoiceIndex = (nextVoiceIndex + 1) % oneShotVoices.count
        voice.player.stop()
        voice.varispeed.rate = max(0.5, min(2.0, rate * jitter))
        voice.player.volume = gain
        voice.player.scheduleBuffer(buf, at: nil, options: [], completionHandler: nil)
        voice.player.play()
    }

    private func setLoop(_ id: SoundID, active: Bool, rate: Float, fadeIn: Double, fadeOut: Double) {
        guard let ch = loopChannels[id] else { return }
        if active {
            if !ch.isPlaying {
                ensureStarted()
                guard isEngineStarted, let buf = loopBuffers[id] ?? buffers[id] else { return }
                ch.player.stop()
                ch.varispeed.rate = rate
                ch.currentGain = 0.001
                ch.player.volume = ch.currentGain
                ch.player.scheduleBuffer(buf, at: nil, options: .loops, completionHandler: nil)
                ch.player.play()
                ch.isPlaying = true
            } else if abs(ch.varispeed.rate - rate) > 0.005 {
                ch.varispeed.rate = rate
            }
            ch.targetGain = 1.0
            ch.fadeDuration = max(0.02, fadeIn)
        } else if ch.isPlaying {
            ch.targetGain = 0.0
            ch.fadeDuration = max(0.02, fadeOut)
        }
    }

    private func fadeOutAllLoops(immediate: Bool) {
        for ch in loopChannels.values where ch.isPlaying {
            if immediate {
                ch.player.stop()
                ch.isPlaying = false
                ch.currentGain = 0
                ch.targetGain = 0
                ch.player.volume = 0
            } else {
                ch.targetGain = 0
                ch.fadeDuration = 0.15
            }
        }
    }

    private func advanceLoopFades(dt rawDt: Double) {
        let dt = min(max(rawDt, 1.0 / 240.0), 0.1)
        for ch in loopChannels.values where ch.isPlaying {
            if ch.targetGain > ch.currentGain {
                let step = Float(dt / max(0.02, ch.fadeDuration))
                ch.currentGain = min(ch.targetGain, ch.currentGain + step)
                ch.player.volume = ch.currentGain
            } else if ch.targetGain < ch.currentGain {
                // Smooth exponential tail matching WebAudio `setTargetAtTime(0, now, out / 3)`
                let tau = max(0.015, ch.fadeDuration / 3.0)
                ch.currentGain *= Float(exp(-dt / tau))
                if ch.currentGain < 0.003 {
                    ch.currentGain = 0
                    ch.player.volume = 0
                    ch.player.stop()
                    ch.isPlaying = false
                } else {
                    ch.player.volume = ch.currentGain
                }
            }
        }
    }

    private func attachVoice(_ voice: OneShotVoice) {
        engine.attach(voice.player)
        engine.attach(voice.varispeed)
        engine.connect(voice.player, to: voice.varispeed, format: pcmFormat)
        engine.connect(voice.varispeed, to: engine.mainMixerNode, format: pcmFormat)
    }

    private func ensureStarted() {
        if engine.isRunning {
            isEngineStarted = true
            return
        }
        do {
            try engine.start()
            isEngineStarted = true
        } catch {
            isEngineStarted = false
        }
    }

    // MARK: - Asset Loading & Loop Slicing

    private func resolveSoundURL(for id: SoundID) -> URL? {
        if let appBundleURL = Bundle.main.url(forResource: id.rawValue, withExtension: "mp3", subdirectory: "Sounds") {
            return appBundleURL
        }
        if let swiftPMURL = Bundle.module.url(forResource: id.rawValue, withExtension: "mp3", subdirectory: "Sounds") {
            return swiftPMURL
        }
        return nil
    }

    private func loadAllAssets() {
        for id in SoundID.allCases {
            guard let url = resolveSoundURL(for: id),
                  let decoded = decodeMP3(at: url) else {
                continue
            }
            buffers[id] = decoded
            if let win = id.loopWindow, let sliced = sliceBuffer(decoded, startSec: win.start, durationSec: win.duration) {
                loopBuffers[id] = sliced
            }
        }
    }

    private func decodeMP3(at url: URL) -> AVAudioPCMBuffer? {
        guard let file = try? AVAudioFile(forReading: url) else { return nil }
        let srcFormat = file.processingFormat
        var chunks: [AVAudioPCMBuffer] = []
        var totalFrames: AVAudioFrameCount = 0
        let chunkSize: AVAudioFrameCount = 8192

        while true {
            guard let chunk = AVAudioPCMBuffer(pcmFormat: srcFormat, frameCapacity: chunkSize) else { break }
            do {
                try file.read(into: chunk, frameCount: chunkSize)
            } catch {
                break
            }
            if chunk.frameLength == 0 { break }
            chunks.append(chunk)
            totalFrames += chunk.frameLength
        }
        guard totalFrames > 0,
              let fullSrc = AVAudioPCMBuffer(pcmFormat: srcFormat, frameCapacity: totalFrames) else {
            return nil
        }
        fullSrc.frameLength = totalFrames
        let chCount = Int(srcFormat.channelCount)
        var writeOffset = 0
        for chunk in chunks {
            let count = Int(chunk.frameLength)
            for ch in 0..<chCount {
                if let srcPtr = chunk.floatChannelData?[ch], let dstPtr = fullSrc.floatChannelData?[ch] {
                    dstPtr.advanced(by: writeOffset).update(from: srcPtr, count: count)
                }
            }
            writeOffset += count
        }

        if srcFormat.sampleRate == pcmFormat.sampleRate && srcFormat.channelCount == pcmFormat.channelCount {
            return fullSrc
        }

        // Convert sample rate / channel layout into engine's 44.1kHz mono format
        guard let converter = AVAudioConverter(from: srcFormat, to: pcmFormat) else { return nil }
        let ratio = pcmFormat.sampleRate / srcFormat.sampleRate
        let outCap = AVAudioFrameCount(ceil(Double(totalFrames) * ratio)) + 64
        guard let outBuf = AVAudioPCMBuffer(pcmFormat: pcmFormat, frameCapacity: outCap) else { return nil }
        var consumed = false
        var convError: NSError?
        converter.convert(to: outBuf, error: &convError) { _, outStatus in
            if consumed {
                outStatus.pointee = .endOfStream
                return nil
            }
            consumed = true
            outStatus.pointee = .haveData
            return fullSrc
        }
        return convError == nil && outBuf.frameLength > 0 ? outBuf : nil
    }

    private func sliceBuffer(_ src: AVAudioPCMBuffer, startSec: Double, durationSec: Double) -> AVAudioPCMBuffer? {
        let sr = src.format.sampleRate
        let total = Int(src.frameLength)
        let startIdx = min(max(0, Int((startSec * sr).rounded())), max(0, total - 1))
        let desiredEnd = Int(((startSec + durationSec) * sr).rounded())
        let endIdx = min(total, max(startIdx + 1, desiredEnd))
        let count = endIdx - startIdx
        guard count > 0,
              let out = AVAudioPCMBuffer(pcmFormat: src.format, frameCapacity: AVAudioFrameCount(count)),
              let srcPtr = src.floatChannelData?[0],
              let dstPtr = out.floatChannelData?[0] else {
            return nil
        }
        out.frameLength = AVAudioFrameCount(count)
        dstPtr.update(from: srcPtr.advanced(by: startIdx), count: count)
        return out
    }
}
