import * as fs from 'node:fs';
import * as path from 'node:path';
import { AppSettingsData, DEFAULT_SETTINGS, sanitizeSettings } from '../shared/settings';

export class SettingsStore {
  private filePath: string;
  private data: AppSettingsData;

  constructor(dir: string) {
    this.filePath = path.join(dir, 'catcursor-settings.json');
    this.data = this.load();
  }

  private load(): AppSettingsData {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<AppSettingsData>;
        return sanitizeSettings(raw);
      }
    } catch (e) {
      console.error('Failed to load settings, falling back to defaults', e);
    }
    return { ...DEFAULT_SETTINGS };
  }

  get(): AppSettingsData { return { ...this.data }; }

  update(patch: Partial<AppSettingsData>): AppSettingsData {
    this.data = sanitizeSettings({ ...this.data, ...patch });
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(this.filePath, JSON.stringify(this.data, null, 2), 'utf8');
    } catch (e) {
      console.error('Failed to persist settings', e);
    }
    return this.get();
  }
}
