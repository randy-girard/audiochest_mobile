// A short, on-device record of what the player did and why, so a skip or
// replay seen on the phone can be traced afterwards (Settings → Playback log).
// It holds track ids and positions only — never URLs, which carry the token.

export const PLAYBACK_LOG_KEY = 'audiochest.playbackLog';
export const PLAYBACK_LOG_LIMIT = 300;

export interface PlaybackLogStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type LogDetails = Record<string, string | number | boolean | null | undefined>;

let memory: string[] | null = null;

function storage(): PlaybackLogStorage | null {
  try {
    return window.localStorage;
  } catch (error) {
    return null;
  }
}

function load(store: PlaybackLogStorage | null): string[] {
  if (memory) return memory;
  memory = [];
  if (!store) return memory;
  try {
    const parsed = JSON.parse(store.getItem(PLAYBACK_LOG_KEY) || '[]');
    if (Array.isArray(parsed)) memory = parsed.filter((line) => typeof line === 'string');
  } catch (error) {
    // A damaged log is simply started over.
  }
  return memory;
}

function formatValue(value: LogDetails[string]): string {
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : value.toFixed(2);
  return String(value);
}

export function formatLogLine(at: Date, event: string, details?: LogDetails): string {
  const time = at.toISOString().slice(5, 23).replace('T', ' ');
  const parts = details
    ? Object.keys(details)
      .filter((key) => details[key] !== undefined)
      .map((key) => `${key}=${formatValue(details[key])}`)
    : [];
  return [time, event].concat(parts).join(' ');
}

export function logPlayback(event: string, details?: LogDetails, now = new Date()): void {
  const store = storage();
  const lines = load(store);
  lines.push(formatLogLine(now, event, details));
  if (lines.length > PLAYBACK_LOG_LIMIT) lines.splice(0, lines.length - PLAYBACK_LOG_LIMIT);
  if (!store) return;
  try {
    store.setItem(PLAYBACK_LOG_KEY, JSON.stringify(lines));
  } catch (error) {
    // Storage full or unavailable: the in-memory log still works this session.
  }
}

export function readPlaybackLog(): string[] {
  return load(storage()).slice();
}

export function clearPlaybackLog(): void {
  memory = [];
  const store = storage();
  if (!store) return;
  try {
    store.removeItem(PLAYBACK_LOG_KEY);
  } catch (error) {
    // Ignore storage errors.
  }
}

/** Test hook: forget the in-memory copy so the next read comes from storage. */
export function resetPlaybackLogCache(): void {
  memory = null;
}
