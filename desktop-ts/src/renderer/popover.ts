import { ALL_COATS, CAT_COAT_DISPLAY_NAME, CAT_CLIP_META, CursorFollowMode, CatClip } from '../core/types';
import { paletteFor } from '../core/palette';
import { colorToCSS } from '../core/palette';
import type { AppSettingsData } from '../shared/settings';
import type { CatPreloadApi } from '../preload/index';

declare global {
  interface Window { catApi: CatPreloadApi }
}

const api = window.catApi;
let current: AppSettingsData | null = null;

const coatWrap = document.getElementById('coats')!;
for (const coat of ALL_COATS) {
  const pal = paletteFor(coat);
  const btn = document.createElement('button');
  btn.className = 'coat';
  btn.dataset.coat = coat;
  const fur = colorToCSS(pal.fur);
  const eye = colorToCSS(pal.eye);
  btn.innerHTML = `<span class="swatch" style="background:${fur};border-color:${eye}"></span><span>${CAT_COAT_DISPLAY_NAME[coat]}</span>`;
  btn.addEventListener('click', () => { void api.patchSettings({ coat }); });
  coatWrap.appendChild(btn);
}

const modeLabels: Array<[CursorFollowMode, string]> = [
  ['onPointer', 'On cursor'], ['companion', 'Companion'], ['pet', 'Desktop pet'],
];
const modeWrap = document.getElementById('modes')!;
for (const [m, label] of modeLabels) {
  const b = document.createElement('button');
  b.textContent = label;
  b.dataset.mode = m;
  b.addEventListener('click', () => { void api.patchSettings({ followMode: m }); });
  modeWrap.appendChild(b);
}

const dotWrap = document.getElementById('dotModes')!;
for (const [m, label] of [['off', 'Off'], ['classic', 'Dot'], ['laser', 'Laser']] as const) {
  const b = document.createElement('button');
  b.textContent = label;
  b.dataset.dot = m;
  b.addEventListener('click', () => { void api.patchSettings({ pointerDotStyle: m }); });
  dotWrap.appendChild(b);
}

const quickClips: CatClip[] = ['meow', 'purrAndTurn', 'stretch', 'spinAndFall', 'roll', 'sleep'];
const quickWrap = document.getElementById('quick')!;
const quickNames: Record<string, string> = { purrAndTurn: 'Purr', spinAndFall: 'Spin' };
for (const clip of quickClips) {
  const b = document.createElement('button');
  b.className = 'btn';
  b.textContent = quickNames[clip] ?? CAT_CLIP_META[clip].displayName;
  b.addEventListener('click', () => { api.triggerClip(clip); });
  quickWrap.appendChild(b);
}

function bindCheckbox(id: keyof AppSettingsData): void {
  const el = document.getElementById(id) as HTMLInputElement;
  el.addEventListener('change', () => { void api.patchSettings({ [id]: el.checked } as Partial<AppSettingsData>); });
}
['showPetAreaBorder', 'soundEnabled', 'reactToVolume', 'reactToShake', 'reactToScroll', 'idleSleepEnabled', 'showBones', 'launchAtLogin']
  .forEach((k) => bindCheckbox(k as keyof AppSettingsData));

const sizeEl = document.getElementById('sizeScale') as HTMLInputElement;
sizeEl.addEventListener('input', () => { void api.patchSettings({ sizeScale: Number(sizeEl.value) }); });
const volEl = document.getElementById('soundVolume') as HTMLInputElement;
volEl.addEventListener('input', () => { void api.patchSettings({ soundVolume: Number(volEl.value), soundEnabled: Number(volEl.value) > 0 }); });

document.getElementById('enabledToggle')!.addEventListener('click', () => api.togglePause());
document.getElementById('pickAreaBtn')!.addEventListener('click', () => api.pickPetArea());
document.getElementById('resetAreaBtn')!.addEventListener('click', () => api.resetPetArea());
document.getElementById('quitBtn')!.addEventListener('click', () => api.quitApp());

function render(s: AppSettingsData): void {
  current = s;
  document.getElementById('enabledToggle')!.classList.toggle('on', s.isEnabled);
  document.getElementById('statusText')!.textContent = !s.isEnabled
    ? 'Paused'
    : s.followMode === 'pet' ? 'Roaming in Desktop pet mode' : s.followMode === 'companion' ? 'Sitting beside your cursor' : 'Following your cursor';
  document.querySelectorAll<HTMLButtonElement>('.coat').forEach((b) => b.classList.toggle('active', b.dataset.coat === s.coat));
  document.querySelectorAll<HTMLButtonElement>('#modes button').forEach((b) => b.classList.toggle('active', b.dataset.mode === s.followMode));
  document.querySelectorAll<HTMLButtonElement>('#dotModes button').forEach((b) => b.classList.toggle('active', b.dataset.dot === s.pointerDotStyle));
  document.getElementById('petSection')!.classList.toggle('visible', s.followMode === 'pet');

  sizeEl.value = String(s.sizeScale);
  document.getElementById('sizeVal')!.textContent = `${s.sizeScale.toFixed(2)}×`;
  volEl.value = String(s.soundVolume);

  const checks: Array<[keyof AppSettingsData, boolean]> = [
    ['showPetAreaBorder', s.showPetAreaBorder], ['soundEnabled', s.soundEnabled],
    ['reactToVolume', s.reactToVolume], ['reactToShake', s.reactToShake], ['reactToScroll', s.reactToScroll],
    ['idleSleepEnabled', s.idleSleepEnabled], ['showBones', s.showBones], ['launchAtLogin', s.launchAtLogin],
  ];
  for (const [id, val] of checks) (document.getElementById(id) as HTMLInputElement).checked = val;
}

api.onSettingsChanged(render);
void api.getSettings().then(render);
void current;
