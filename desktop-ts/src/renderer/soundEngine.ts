import { CatClip, CatCoat, CatSoundCue } from '../core/types';

type SoundID =
  | 'meow1' | 'meow2' | 'meow3' | 'meow4'
  | 'mew1' | 'mew2' | 'pat' | 'pats'
  | 'rub' | 'drop' | 'fall' | 'roll' | 'purr' | 'sleep';

const ALL_SOUNDS: SoundID[] = [
  'meow1', 'meow2', 'meow3', 'meow4', 'mew1', 'mew2', 'pat', 'pats',
  'rub', 'drop', 'fall', 'roll', 'purr', 'sleep',
];

const LOOP_WINDOWS: Partial<Record<SoundID, { start: number; duration: number }>> = {
  roll: { start: 0.1, duration: 0.46 },
  purr: { start: 0.1, duration: 8.03263 },
  sleep: { start: 0.1, duration: 5.37363 },
};

function coatRate(coat: CatCoat): number {
  switch (coat) {
    case 'black': return 1.06;
    case 'orange': return 0.88;
    case 'tuxedo': return 1.04;
    case 'white': return 1.08;
    case 'gray': return 0.96;
    case 'dayu': return 1.10;
  }
}

interface LoopVoice {
  source: AudioBufferSourceNode | null;
  gain: GainNode;
  playing: boolean;
}

/** WebAudio port of macOS SoundEngine.swift (same pools, rates, loop windows and fade envelopes). */
export class SoundEngine {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private buffers: Partial<Record<SoundID, AudioBuffer>> = {};
  private loopBuffers: Partial<Record<SoundID, AudioBuffer>> = {};
  private loops: Partial<Record<SoundID, LoopVoice>> = {};
  private lastGroupPlayTime: Record<string, number> = {};
  private meowCursor = 0;
  private lastSyncedClip: CatClip | null = null;
  private sleepEnteredAt = -1e9;
  private purrPreviewTimer: ReturnType<typeof setTimeout> | null = null;
  private voiceIndex = 0;
  private activeOneShots: AudioBufferSourceNode[] = [];
  private fallSource: AudioBufferSourceNode | null = null;
  private ready = false;

  enabled = true;
  masterVolume = 0.65;
  coat: CatCoat = 'black';

  /** rawFiles maps sound id (without extension) to encoded MP3 bytes. */
  async init(rawFiles: Record<string, ArrayBuffer | Uint8Array>): Promise<number> {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new AudioCtx({ latencyHint: 'interactive' });
    this.ctx = ctx;
    this.master = ctx.createGain();
    this.master.gain.value = this.enabled ? this.masterVolume : 0;
    this.master.connect(ctx.destination);

    let loaded = 0;
    for (const id of ALL_SOUNDS) {
      const raw = rawFiles[id];
      if (!raw) continue;
      try {
        const bytes = raw instanceof Uint8Array ? raw.slice().buffer : raw.slice(0);
        const buf = await ctx.decodeAudioData(bytes);
        this.buffers[id] = buf;
        const win = LOOP_WINDOWS[id];
        if (win) this.loopBuffers[id] = this.sliceBuffer(ctx, buf, win.start, win.duration);
        loaded++;
      } catch (e) {
        console.error('Failed to decode sound', id, e);
      }
    }

    for (const id of ['purr', 'roll', 'sleep'] as SoundID[]) {
      const gain = ctx.createGain();
      gain.gain.value = 0;
      gain.connect(this.master);
      this.loops[id] = { source: null, gain, playing: false };
    }
    this.ready = true;
    (window as unknown as { __soundLoadedCount: number }).__soundLoadedCount = loaded;
    if (ctx.state === 'suspended') {
      // Resume on first user gesture if autoplay policy blocks initial playback.
      const resume = (): void => { void ctx.resume(); };
      window.addEventListener('mousedown', resume, { once: true });
      window.addEventListener('keydown', resume, { once: true });
    }
    return loaded;
  }

  private sliceBuffer(ctx: AudioContext, src: AudioBuffer, startSec: number, durationSec: number): AudioBuffer {
    const sr = src.sampleRate;
    const total = src.length;
    const startIdx = Math.min(Math.max(0, Math.round(startSec * sr)), Math.max(0, total - 1));
    const endIdx = Math.min(total, Math.max(startIdx + 1, Math.round((startSec + durationSec) * sr)));
    const count = Math.max(1, endIdx - startIdx);
    const out = ctx.createBuffer(1, count, sr);
    const dst = out.getChannelData(0);
    const ch0 = src.getChannelData(0);
    for (let i = 0; i < count; i++) dst[i] = ch0[startIdx + i] ?? 0;
    return out;
  }

  get loadedAssetCount(): number { return Object.keys(this.buffers).length; }
  get isReady(): boolean { return this.ready; }

  private now(): number { return this.ctx ? this.ctx.currentTime : 0; }

  private ensureRunning(): boolean {
    if (!this.enabled || this.masterVolume <= 0.01 || !this.ctx || !this.master) return false;
    if (this.ctx.state === 'suspended') void this.ctx.resume();
    this.master.gain.setTargetAtTime(this.masterVolume, this.now(), 0.02);
    return true;
  }

  play(cue: CatSoundCue): void {
    switch (cue.type) {
      case 'meow': this.playMeow(cue.pitch > 0.90); break;
      case 'pawTap': {
        const id: SoundID = cue.intensity >= 0.95 ? 'pats' : 'pat';
        this.playOneShot(id, 1.0, 0.16, 1.0, id, 0.04);
        break;
      }
      case 'spinDizzy': this.playFall(); break;
      case 'purr': this.triggerPurrPreview(); break;
      case 'rollWhoosh': this.playOneShot('roll', 1.0, 0.08, 0.85, 'rollOneShot', 0.25); break;
      case 'wakeStretch': {
        const pool: SoundID[] = ['mew1', 'mew2'];
        const pick = pool[Math.floor(Math.random() * pool.length)];
        this.playOneShot(pick, coatRate(this.coat), 0.10, 0.55, 'wake', 0.4);
        break;
      }
    }
  }

  syncState(clip: CatClip, coat: CatCoat, active: boolean): void {
    this.coat = coat;
    if (!this.ready || !this.ctx) return;
    if (!active || !this.enabled || this.masterVolume <= 0.01) {
      this.lastSyncedClip = null;
      this.fadeOutAllLoops();
      this.stopFallVoice();
      return;
    }
    const now = performance.now() / 1000;
    if (clip !== this.lastSyncedClip) {
      const prev = this.lastSyncedClip;
      this.lastSyncedClip = clip;
      const isGrabNow = clip === 'stretch' || clip === 'drag';
      const wasGrabPrev = prev === 'stretch' || prev === 'drag';
      if (isGrabNow && !wasGrabPrev) this.playOneShot('rub', 1.0, 0.10, 1.0, 'rub', 0.06);
      else if (wasGrabPrev && !isGrabNow && clip !== 'spinAndFall') this.playOneShot('drop', 1.0, 0.10, 1.0, 'drop', 0.06);
      if (clip === 'spinAndFall') this.playFall();
      else if (prev === 'spinAndFall') this.stopFallVoice();
      if (clip === 'sleep') this.sleepEnteredAt = now;
    }
    const rate = coatRate(coat);
    this.setLoop('purr', clip === 'purrAndTurn', rate, 0.35, 0.60);
    this.setLoop('roll', clip === 'roll', 1.0, 0.08, 0.12);
    this.setLoop('sleep', clip === 'sleep' && (now - this.sleepEnteredAt) < 14.0, rate, 1.20, 1.60);
  }

  stopAll(): void {
    if (this.purrPreviewTimer) clearTimeout(this.purrPreviewTimer);
    this.purrPreviewTimer = null;
    this.lastSyncedClip = null;
    for (const s of this.activeOneShots) { try { s.stop(); } catch { /* already stopped */ } }
    this.activeOneShots = [];
    this.stopFallVoice();
    for (const lv of Object.values(this.loops)) {
      if (lv?.source) { try { lv.source.stop(); } catch { /* noop */ } }
      if (lv) {
        lv.source = null;
        lv.playing = false;
        lv.gain.gain.setTargetAtTime(0, this.now(), 0.05);
      }
    }
  }

  private playOneShot(id: SoundID, rate: number, vary: number, gainVal: number, group: string, gap: number): void {
    if (!this.ensureRunning()) return;
    const ctx = this.ctx!, master = this.master!;
    const buf = this.buffers[id];
    if (!buf) return;
    const t = performance.now() / 1000;
    const prev = this.lastGroupPlayTime[group];
    if (prev !== undefined && t - prev < gap) return;
    this.lastGroupPlayTime[group] = t;

    const jitter = 1 + (Math.random() - 0.5) * vary;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = Math.max(0.5, Math.min(2.0, rate * jitter));
    const g = ctx.createGain();
    g.gain.value = gainVal;
    src.connect(g);
    g.connect(master);
    src.start();
    this.activeOneShots.push(src);
    this.voiceIndex = (this.voiceIndex + 1) % 6;
    src.onended = () => {
      this.activeOneShots = this.activeOneShots.filter((s) => s !== src);
      try { src.disconnect(); g.disconnect(); } catch { /* noop */ }
    };
  }

  private playMeow(loud: boolean): void {
    const loudPool: SoundID[] = ['meow1', 'meow2', 'meow3', 'meow4'];
    const softPool: SoundID[] = ['mew1', 'mew2'];
    let chosen: SoundID;
    if (loud) {
      this.meowCursor = (this.meowCursor + 1 + Math.floor(Math.random() * 2)) % loudPool.length;
      chosen = loudPool[this.meowCursor];
    } else {
      chosen = softPool[Math.floor(Math.random() * softPool.length)];
    }
    this.playOneShot(chosen, coatRate(this.coat), 0.10, 1.0, 'meow', loud ? 0.70 : 0.35);
  }

  private playFall(): void {
    if (!this.ensureRunning()) return;
    const ctx = this.ctx!, master = this.master!;
    const buf = this.buffers.fall;
    if (!buf) return;
    const t = performance.now() / 1000;
    if (this.lastGroupPlayTime.fall !== undefined && t - this.lastGroupPlayTime.fall < 0.15) return;
    this.lastGroupPlayTime.fall = t;
    this.stopFallVoice();
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = 1.0;
    src.connect(master);
    src.start();
    this.fallSource = src;
    src.onended = () => { if (this.fallSource === src) this.fallSource = null; };
  }

  private stopFallVoice(): void {
    if (this.fallSource) {
      try { this.fallSource.stop(); } catch { /* noop */ }
      this.fallSource = null;
    }
  }

  private triggerPurrPreview(): void {
    if (!this.ensureRunning()) return;
    const ctx = this.ctx!, master = this.master!;
    const buf = this.loopBuffers.purr ?? this.buffers.purr;
    if (!buf) return;
    if (this.purrPreviewTimer) clearTimeout(this.purrPreviewTimer);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = coatRate(this.coat);
    const g = ctx.createGain();
    g.gain.value = 0.9;
    src.connect(g);
    g.connect(master);
    src.start();
    this.purrPreviewTimer = setTimeout(() => {
      try { src.stop(); } catch { /* noop */ }
    }, 2400);
  }

  private setLoop(id: SoundID, active: boolean, rate: number, fadeIn: number, fadeOut: number): void {
    const ch = this.loops[id];
    if (!ch || !this.ctx) return;
    const ctx = this.ctx;
    if (active) {
      if (!ch.playing) {
        if (!this.enabled || this.masterVolume <= 0.01) return;
        const buf = this.loopBuffers[id] ?? this.buffers[id];
        if (!buf) return;
        if (ctx.state === 'suspended') void ctx.resume();
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.loop = true;
        src.playbackRate.value = rate;
        src.connect(ch.gain);
        ch.gain.gain.cancelScheduledValues(this.now());
        ch.gain.gain.setValueAtTime(0.001, this.now());
        ch.gain.gain.setTargetAtTime(1.0, this.now(), Math.max(0.02, fadeIn) / 3);
        src.start();
        ch.source = src;
        ch.playing = true;
      } else {
        if (ch.source && Math.abs(ch.source.playbackRate.value - rate) > 0.005) {
          ch.source.playbackRate.setTargetAtTime(rate, this.now(), 0.05);
        }
        ch.gain.gain.setTargetAtTime(1.0, this.now(), Math.max(0.02, fadeIn) / 3);
      }
    } else if (ch.playing) {
      ch.gain.gain.setTargetAtTime(0.0, this.now(), Math.max(0.015, fadeOut / 3) / 1.0);
      // Stop source after fade completes.
      const oldSrc = ch.source;
      ch.playing = false;
      ch.source = null;
      setTimeout(() => {
        if (oldSrc) { try { oldSrc.stop(); oldSrc.disconnect(); } catch { /* noop */ } }
      }, Math.max(80, fadeOut * 1000));
    }
  }

  private fadeOutAllLoops(): void {
    for (const id of ['purr', 'roll', 'sleep'] as SoundID[]) {
      this.setLoop(id, false, 1.0, 0.05, 0.15);
    }
  }
}
