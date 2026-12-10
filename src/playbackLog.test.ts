import {
  clearPlaybackLog,
  formatLogLine,
  logPlayback,
  PLAYBACK_LOG_KEY,
  PLAYBACK_LOG_LIMIT,
  readPlaybackLog,
  resetPlaybackLogCache,
} from './playbackLog';

describe('playbackLog', () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetPlaybackLogCache();
  });

  it('formats a line with the time, event and details', () => {
    const line = formatLogLine(new Date('2026-12-10T14:03:05.250Z'), 'ended', {
      verdict: 'advance', time: 179.5, started: true, skip: undefined,
    });
    expect(line).toBe('12-10 14:03:05.250 ended verdict=advance time=179.50 started=true');
  });

  it('keeps entries across reloads and drops the oldest past the limit', () => {
    for (let i = 0; i < PLAYBACK_LOG_LIMIT + 5; i += 1) logPlayback('load', { id: i });
    resetPlaybackLogCache();
    const lines = readPlaybackLog();
    expect(lines).toHaveLength(PLAYBACK_LOG_LIMIT);
    expect(lines[0]).toMatch(/id=5$/);
    expect(JSON.parse(window.localStorage.getItem(PLAYBACK_LOG_KEY) || '[]')).toHaveLength(PLAYBACK_LOG_LIMIT);
  });

  it('can be cleared', () => {
    logPlayback('next');
    clearPlaybackLog();
    expect(readPlaybackLog()).toEqual([]);
    expect(window.localStorage.getItem(PLAYBACK_LOG_KEY)).toBeNull();
  });
});
