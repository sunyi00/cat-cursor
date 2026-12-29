import { contextBridge, ipcRenderer, IpcRendererEvent } from 'electron';
import type { CatClip, CatSoundCue } from '../core/types';
import type { AppSettingsData } from '../shared/settings';

export interface FramePayload {
  pose: unknown;
  yaw: number;
  coat: AppSettingsData['coat'];
  sizeScale: number;
  showBones: boolean;
  clip: CatClip;
  active: boolean;
  soundEnabled: boolean;
  soundVolume: number;
  cues: CatSoundCue[];
}

const api = {
  loadSounds: (): Promise<Record<string, Uint8Array>> => ipcRenderer.invoke('sounds:load'),
  getSettings: (): Promise<AppSettingsData> => ipcRenderer.invoke('settings:get'),
  patchSettings: (patch: Partial<AppSettingsData>): Promise<AppSettingsData> =>
    ipcRenderer.invoke('settings:patch', patch),
  triggerClip: (clip: CatClip): void => { ipcRenderer.send('clip:trigger', clip); },
  togglePause: (): void => { ipcRenderer.send('app:togglePause'); },
  quitApp: (): void => { ipcRenderer.send('app:quit'); },
  pickPetArea: (): void => { ipcRenderer.send('pet:pickArea'); },
  resetPetArea: (): void => { ipcRenderer.send('pet:resetArea'); },
  closePopover: (): void => { ipcRenderer.send('popover:close'); },
  sendPickerResult: (result: { rect: { x: number; y: number; width: number; height: number } | null }): void => {
    ipcRenderer.send('picker:result', result);
  },
  onFrame: (cb: (payload: FramePayload) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, payload: FramePayload): void => cb(payload);
    ipcRenderer.on('frame:update', listener);
    return () => ipcRenderer.removeListener('frame:update', listener);
  },
  onSettingsChanged: (cb: (settings: AppSettingsData) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, s: AppSettingsData): void => cb(s);
    ipcRenderer.on('settings:changed', listener);
    return () => ipcRenderer.removeListener('settings:changed', listener);
  },
};

export type CatPreloadApi = typeof api;
contextBridge.exposeInMainWorld('catApi', api);
