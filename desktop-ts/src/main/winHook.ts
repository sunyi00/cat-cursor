import { ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface HookEvents {
  onMouseDown(x: number, y: number, button: number): void;
  onMouseUp(x: number, y: number, button: number): void;
  onWheel(x: number, y: number, delta: number): void;
  onVolume(value: number, muted: boolean): void;
}

/** Manages the bundled C# CatCursorHook.exe child process emitting newline-delimited JSON on stdout. */
export class WinHookManager {
  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = '';
  private stopped = false;
  private volumeTimer: NodeJS.Timeout | null = null;
  private lastVolumeKey = '';

  constructor(private events: HookEvents) {}

  get isRunning(): boolean { return this.child !== null; }

  start(appPath: string, resourcesPath: string): void {
    if (process.platform !== 'win32') return;
    const exe = this.resolveExe(appPath, resourcesPath);
    if (!exe) {
      console.warn('CatCursorHook.exe not found; global mouse click/scroll hook disabled');
      return;
    }
    const proc = spawn(exe, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.child = proc;
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => {
      this.buffer += chunk;
      let idx: number;
      while ((idx = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (line) this.handleLine(line);
      }
    });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (d: string) => console.error('[hook]', d));
    proc.on('exit', (code) => {
      console.warn('CatCursorHook exited with code', code);
      if (this.child === proc) this.child = null;
    });
    proc.on('error', (err) => console.error('CatCursorHook error', err));

    // Keep-alive ping also verifies stdin pipe stays open.
    this.volumeTimer = setInterval(() => {
      if (proc.stdin.writable) proc.stdin.write('ping\n');
    }, 30000);
  }

  private resolveExe(appPath: string, resourcesPath: string): string | null {
    const candidates = [
      process.env.CAT_HOOK_HELPER_PATH ?? '',
      path.join(resourcesPath, 'hook', 'CatCursorHook.exe'),
      path.join(appPath, 'tools', 'win-hook-helper', 'bin', 'Release', 'net8.0', 'win-x64', 'publish', 'CatCursorHook.exe'),
      path.join(appPath, 'tools', 'win-hook-helper', 'bin', 'Release', 'net8.0', 'win-x64', 'CatCursorHook.exe'),
    ].filter(Boolean);
    for (const p of candidates) {
      try { if (fs.existsSync(p)) return p; } catch { /* ignore */ }
    }
    return null;
  }

  private handleLine(line: string): void {
    try {
      const msg = JSON.parse(line) as Record<string, unknown>;
      switch (msg.type) {
        case 'down': this.events.onMouseDown(Number(msg.x), Number(msg.y), Number(msg.button)); break;
        case 'up': this.events.onMouseUp(Number(msg.x), Number(msg.y), Number(msg.button)); break;
        case 'wheel': this.events.onWheel(Number(msg.x), Number(msg.y), Number(msg.delta)); break;
        case 'volume': {
          const key = `${msg.value}|${msg.muted}`;
          if (key !== this.lastVolumeKey) {
            this.lastVolumeKey = key;
            this.events.onVolume(Number(msg.value), Boolean(msg.muted));
          }
          break;
        }
        default: break;
      }
    } catch {
      // Non-JSON diagnostic output ignored.
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.volumeTimer) clearInterval(this.volumeTimer);
    this.volumeTimer = null;
    const proc = this.child;
    this.child = null;
    if (proc) {
      try { proc.stdin.write('quit\n'); } catch { /* noop */ }
      try { proc.stdin.end(); } catch { /* noop */ }
      setTimeout(() => { try { proc.kill(); } catch { /* noop */ } }, 500).unref();
    }
    void this.stopped;
  }
}
