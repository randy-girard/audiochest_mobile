/* eslint-disable no-loop-func, no-await-in-loop */
import React from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { PlayerProvider, usePlayer } from './PlayerContext';
import { Track } from './types';

// The player is driven through a simulated <audio> element that follows the
// event order Chromium / Android WebView uses, including the quirks that make
// skipping and replay bugs show up only after a song has played to (or near)
// its end:
//  * when a song finishes, `pause` is queued before `ended`;
//  * calling play() on a finished song seeks it back to 0 and restarts it;
//  * on Android, right after `src` changes the element still reports the
//    previous song's position and duration until new metadata arrives.

jest.mock('./AuthContext', () => {
  const client = { audioSrc: (track: { id: number }) => `https://music.test/tracks/${track.id}/audio` };
  const value = { client, session: { server: 'https://music.test', email: 'a@b.c', token: 't' } };
  return { useAuth: () => value };
});

// A stand-in for the native side (NowPlayingPlugin + MainActivity), off unless a
// test enables it. `nativeDispatch` follows MainActivity.dispatchTransport: the
// command goes to the plugin listeners and to the page bridge, and is also
// queued as "pending" when the plugin has no listener registered yet.
const mockNative = {
  enabled: false,
  /** Capacitor registers addListener asynchronously; until then hasListeners() is false. */
  listening: true,
  pending: null as string | null,
  pendingId: 0,
  /** How long ago the native side queued the pending command. */
  pendingAgeMs: 0,
  /** Every command gets its own number, shared by all the copies of it. */
  lastId: 0,
  listeners: [] as Array<(data: { action?: string; id?: number }) => void>,
  appListeners: [] as Array<(state: { isActive: boolean }) => void>,
};

jest.mock('@capacitor/core', () => ({
  Capacitor: {
    isNative: false,
    getPlatform: () => 'web',
    isPluginAvailable: (name: string) => name === 'NowPlaying' && mockNative.enabled,
  },
  Plugins: {
    NowPlaying: {
      update: () => Promise.resolve(),
      addListener: (_event: string, listener: (data: { action?: string; id?: number }) => void) => {
        mockNative.listeners.push(listener);
        return { remove: () => { mockNative.listeners = mockNative.listeners.filter((item) => item !== listener); } };
      },
      consumePendingAction: () => {
        const action = mockNative.pending;
        const id = mockNative.pendingId;
        mockNative.pending = null;
        mockNative.pendingId = 0;
        if (!action) return Promise.resolve({});
        return Promise.resolve({ action, ageMs: mockNative.pendingAgeMs, ...(id ? { id } : {}) });
      },
    },
    App: {
      addListener: (_event: string, listener: (state: { isActive: boolean }) => void) => {
        mockNative.appListeners.push(listener);
        return { remove: () => { mockNative.appListeners = mockNative.appListeners.filter((item) => item !== listener); } };
      },
    },
  },
}));

// The two copies of one command, to be run separately: the page gets to them up
// to seconds apart while the app is in the background.
function nativeCommand(action: string) {
  mockNative.lastId += 1;
  const id = mockNative.lastId;
  const delivered = mockNative.listening && mockNative.listeners.length > 0;
  // The page runs the command asynchronously, after the native side has
  // already queued it as pending.
  if (!delivered) {
    mockNative.pending = action;
    mockNative.pendingId = id;
    mockNative.pendingAgeMs = 0;
  }
  return {
    plugin: () => {
      if (delivered) mockNative.listeners.forEach((listener) => listener({ action, id }));
    },
    bridge: () => {
      const run = (window as unknown as {
        __audiochestTransport?: (action: string, seek: number | null, id?: number) => void;
      }).__audiochestTransport;
      if (run) run(action, null, id);
    },
  };
}

function nativeDispatch(action: string) {
  const command = nativeCommand(action);
  command.plugin();
  command.bridge();
}

const SONG_SECONDS = 180;

class FakeMedia {
  el: HTMLAudioElement;
  src = '';
  paused = true;
  time = 0;
  duration = NaN;
  seeking = false;
  queue: Array<string | (() => void)> = [];
  metadataReady = false;
  staleAfterSrc = true;
  playCalls = 0;
  sources: number[] = [];
  // Extra Android WebView quirks, switched on per test.
  quirks = {
    /** A seek before metadata is ignored, so the old position keeps showing. */
    ignoreEarlySeek: false,
    /** Changing src after a finished song replays that song's `ended`. */
    staleEndedOnSrc: false,
    /** `playing` arrives before the new song's metadata. */
    earlyPlaying: false,
    /** play() on a finished song rewinds asynchronously, so it still reads as ended for a moment. */
    slowRestart: false,
    /** The file claims to be longer than it is (common with VBR MP3s), so it ends early. */
    endsEarlyBy: 0,
    /**
     * Android carries the old song's position into the new one: a rewind sent
     * before metadata reads back as 0 but is lost, and the new song starts
     * where the old one was (clamped to its own length).
     */
    carryPosition: false,
    /**
     * With carryPosition: a rewind sent just after the new song loads reads back
     * as 0:00 (and reports a moment of play there), but the player underneath
     * keeps going from the carried position and finishes the song anyway.
     */
    lostRewind: false,
  };
  rewindPending = false;
  carried = 0;
  error: { code: number } | null = null;
  lengths: Record<number, number> = {};

  lengthOf(id: number): number {
    return this.lengths[id] || SONG_SECONDS;
  }
  forcedEnd = false;

  constructor() {
    const el = document.createElement('audio');
    this.el = el;
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const media = this;
    Object.defineProperties(el, {
      src: {
        configurable: true,
        get: () => media.src,
        set: (value: string) => media.setSrc(value),
      },
      paused: { configurable: true, get: () => media.paused },
      seeking: { configurable: true, get: () => media.seeking },
      ended: { configurable: true, get: () => media.isEnded() },
      error: { configurable: true, get: () => media.error },
      duration: { configurable: true, get: () => media.duration },
      currentTime: {
        configurable: true,
        get: () => media.time,
        set: (value: number) => media.seekTo(value),
      },
      play: { configurable: true, value: () => media.play() },
      pause: { configurable: true, value: () => media.pause() },
      load: { configurable: true, value: () => undefined },
    });
  }

  get trackId(): number {
    const match = /tracks\/(\d+)\//.exec(this.src);
    return match ? Number(match[1]) : 0;
  }

  isEnded(): boolean {
    return this.forcedEnd || (this.duration > 0 && this.time >= this.duration);
  }

  setSrc(value: string) {
    const finished = this.isEnded();
    this.carried = this.time;
    this.rewindPending = false;
    this.forcedEnd = false;
    this.error = null;
    this.src = value;
    this.sources.push(this.trackId);
    this.metadataReady = false;
    this.paused = true;
    if (!this.staleAfterSrc) {
      this.time = 0;
      this.duration = NaN;
    }
    this.queue.push('emptied');
    if (finished && this.quirks.staleEndedOnSrc) this.queue.push('timeupdate', 'ended');
  }

  play(): Promise<void> {
    this.playCalls += 1;
    if (this.error) {
      const failure = new Error('no supported source');
      failure.name = 'NotSupportedError';
      return Promise.reject(failure);
    }
    if (this.isEnded()) {
      this.forcedEnd = false;
      if (this.quirks.slowRestart) {
        const src = this.src;
        this.seeking = true;
        this.queue.push('seeking', () => {
          if (this.src !== src) return;
          this.seeking = false;
          this.time = 0;
        }, 'timeupdate', 'seeked');
      } else {
        this.time = 0;
      }
    }
    if (this.paused) {
      this.paused = false;
      this.queue.push('play');
      if (this.metadataReady || this.quirks.earlyPlaying) this.queue.push('playing');
    }
    return Promise.resolve();
  }

  pause() {
    if (this.paused) return;
    this.paused = true;
    this.queue.push('timeupdate', 'pause');
  }

  seekTo(value: number) {
    if (this.rewindPending) {
      // Reads back as the target and briefly looks like it is playing there.
      this.time = Math.max(0, value);
      this.queue.push('seeking', 'timeupdate', () => {
        if (this.rewindPending && !this.paused) this.time = Math.max(0, value) + 0.25;
      }, 'timeupdate');
      return;
    }
    // Before metadata a real element only remembers the start position; no seek events fire.
    if (this.quirks.ignoreEarlySeek && !this.metadataReady) return;
    if (this.quirks.carryPosition && !this.metadataReady) {
      // Reads back as the new position, but playback will still start at `carried`.
      this.time = Math.max(0, value);
      return;
    }
    this.time = Math.max(0, value);
    this.queue.push('seeking', 'timeupdate', 'seeked');
  }

  /** The connection drops: the element reports a network error and stops producing sound. */
  failNetwork(code = 2) {
    this.error = { code };
    this.queue.push('error');
  }

  /** New source finished loading its metadata. */
  loadMetadata(duration = this.lengthOf(this.trackId)) {
    this.metadataReady = true;
    if (this.quirks.carryPosition) this.time = Math.min(this.carried, duration);
    else if (this.staleAfterSrc) this.time = 0;
    this.duration = duration;
    this.queue.push('durationchange', 'loadedmetadata', 'canplay');
    if (!this.paused) this.queue.push('playing');
    if (this.quirks.carryPosition && !this.paused && this.time >= duration) {
      // Started past its own end: the browser finishes it straight away.
      const src = this.src;
      this.rewindPending = this.quirks.lostRewind;
      this.queue.push(() => {
        const lost = this.rewindPending;
        this.rewindPending = false;
        if (this.src !== src || this.paused || (!lost && this.time < this.duration)) return;
        this.time = this.duration;
        this.paused = true;
        this.queue.push('timeupdate', 'pause', 'ended');
      });
    }
  }

  /** Let playback run forward, firing timeupdate like the browser does. */
  advance(seconds: number) {
    if (this.paused || !this.metadataReady || this.error) return;
    let left = seconds;
    while (left > 0 && !this.paused) {
      const step = Math.min(0.25, left);
      left -= step;
      this.time = Math.min(this.duration, this.time + step);
      const realEnd = this.duration - this.quirks.endsEarlyBy;
      if (this.quirks.endsEarlyBy && this.time >= realEnd) {
        this.time = realEnd;
        this.forcedEnd = true;
        this.paused = true;
        this.queue.push('timeupdate', 'pause', 'ended');
        return;
      }
      if (this.time >= this.duration) {
        this.paused = true;
        this.queue.push('timeupdate', 'pause', 'ended');
        return;
      }
      this.queue.push('timeupdate');
    }
  }
}

let media: FakeMedia;
let now = 1_000_000;
let player: ReturnType<typeof usePlayer>;
const OriginalAudio = window.Audio;

function Probe() {
  player = usePlayer();
  return null;
}

function tracks(count: number): Track[] {
  return Array.from({ length: count }, (_, i) => ({ id: i + 1, title: `Song ${i + 1}` }));
}

async function flush() {
  for (let i = 0; i < 200; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await act(async () => {
      await Promise.resolve();
      const events = media.queue.splice(0, media.queue.length);
      events.forEach((item) => {
        if (typeof item === 'function') item();
        else media.el.dispatchEvent(new Event(item));
      });
      await Promise.resolve();
    });
    if (!media.queue.length) return;
  }
  throw new Error('media events never settled');
}

function tick(ms: number) {
  now += ms;
}

/** Load whatever the player picked and let it play for `seconds`. */
async function listen(seconds: number) {
  await flush();
  if (!media.metadataReady) {
    tick(300);
    media.loadMetadata();
    await flush();
  }
  // Timeupdates arrive in small steps; flush in between so handlers see each one.
  let left = seconds;
  while (left > 0) {
    const step = Math.min(5, left);
    left -= step;
    tick(step * 1000);
    media.advance(step);
    // eslint-disable-next-line no-await-in-loop
    await flush();
    if (media.paused) break;
  }
}

async function listenToEnd() {
  await listen(Math.max(SONG_SECONDS, media.lengthOf(media.trackId)) + 5);
}

async function start(count: number, options: { shuffle: boolean; repeat: 'off' | 'all' | 'one' }, index = 0) {
  window.localStorage.setItem('audiochest.shuffle', options.shuffle ? '1' : '0');
  window.localStorage.setItem('audiochest.repeat', options.repeat);
  render(<PlayerProvider><Probe /></PlayerProvider>);
  await flush();
  await act(async () => {
    player.playTracks(tracks(count), index);
  });
  await flush();
}

beforeEach(() => {
  window.localStorage.clear();
  now = 1_000_000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  media = new FakeMedia();
  Object.assign(mockNative, {
    enabled: false, listening: true, pending: null, pendingId: 0, pendingAgeMs: 0, lastId: 0, listeners: [], appListeners: [],
  });
  (window as unknown as { Audio: unknown }).Audio = function FakeAudio() {
    return media.el;
  };
});

afterEach(() => {
  (window as unknown as { Audio: unknown }).Audio = OriginalAudio;
  jest.restoreAllMocks();
});

describe('PlayerProvider advancing on Android', () => {
  it('moves to the next song when a song plays to the end, instead of replaying it', async () => {
    await start(5, { shuffle: false, repeat: 'all' });
    expect(media.trackId).toBe(1);

    await listenToEnd();
    await listen(1);

    expect(media.trackId).toBe(2);
    expect(player.current && player.current.id).toBe(2);
    expect(media.time).toBeLessThan(5);
  });

  it('plays a sequential queue in order across several finished songs', async () => {
    await start(5, { shuffle: false, repeat: 'all' });
    const heard = [media.trackId];
    for (let i = 0; i < 6; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await listenToEnd();
      // eslint-disable-next-line no-await-in-loop
      await listen(1);
      heard.push(media.trackId);
    }
    expect(heard).toEqual([1, 2, 3, 4, 5, 1, 2]);
  });

  it('shuffles through every song once before repeating any, when songs finish on their own', async () => {
    const count = 12;
    await start(count, { shuffle: true, repeat: 'all' });
    const heard = [media.trackId];
    for (let i = 1; i < count; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await listenToEnd();
      // eslint-disable-next-line no-await-in-loop
      await listen(1);
      heard.push(media.trackId);
    }
    expect(new Set(heard).size).toBe(count);
  });

  it('advances exactly one song when Next is pressed late in a song', async () => {
    await start(5, { shuffle: false, repeat: 'all' });
    await listen(SONG_SECONDS - 3);
    expect(media.trackId).toBe(1);

    tick(1000);
    await act(async () => {
      player.next();
    });
    await listen(2);
    expect(media.trackId).toBe(2);

    // The next song also keeps playing normally afterwards.
    await listen(30);
    expect(media.trackId).toBe(2);
    expect(media.paused).toBe(false);
  });

  it('advances exactly one song per Next press after a song finished on its own', async () => {
    await start(6, { shuffle: false, repeat: 'all' });
    await listenToEnd();
    await listen(10);
    expect(media.trackId).toBe(2);

    for (let expected = 3; expected <= 5; expected += 1) {
      tick(2000);
      // eslint-disable-next-line no-await-in-loop
      await act(async () => {
        player.next();
      });
      // eslint-disable-next-line no-await-in-loop
      await listen(10);
      expect(media.trackId).toBe(expected);
    }
  });

  it('shuffle Next keeps visiting new songs instead of cycling a handful', async () => {
    const count = 30;
    await start(count, { shuffle: true, repeat: 'all' });
    await listenToEnd();
    await listen(5);
    const heard = [media.trackId];
    for (let i = 0; i < count - 2; i += 1) {
      tick(2000);
      // eslint-disable-next-line no-await-in-loop
      await act(async () => {
        player.next();
      });
      // eslint-disable-next-line no-await-in-loop
      await listen(5);
      heard.push(media.trackId);
    }
    // Every Next in a 30-song shuffle should land on a song not heard yet.
    expect(new Set(heard).size).toBe(heard.length);
  });
});

describe('PlayerProvider over a long listening session on Android', () => {
  const quirkSets: Array<[string, Partial<FakeMedia['quirks']>]> = [
    ['plain', {}],
    ['early seek ignored', { ignoreEarlySeek: true }],
    ['stale ended on src change', { staleEndedOnSrc: true }],
    ['early playing', { earlyPlaying: true }],
    ['slow restart', { slowRestart: true }],
    ['file ends 10s before its reported length', { endsEarlyBy: 10 }],
    ['all quirks', { ignoreEarlySeek: true, staleEndedOnSrc: true, earlyPlaying: true, slowRestart: true }],
  ];

  quirkSets.forEach(([name, quirks]) => {
    it(`never skips a song across many finished songs and Next presses (${name})`, async () => {
      Object.assign(media.quirks, quirks);
      const count = 40;
      await start(count, { shuffle: false, repeat: 'all' });
      // Mostly let songs finish, with the odd Next press late in a song.
      for (let i = 0; i < 30; i += 1) {
        if (i % 4 === 3) {
          // eslint-disable-next-line no-await-in-loop
          await listen(SONG_SECONDS - 4 - media.quirks.endsEarlyBy);
          tick(500);
          // eslint-disable-next-line no-await-in-loop
          await act(async () => {
            player.next();
          });
        } else {
          // eslint-disable-next-line no-await-in-loop
          await listenToEnd();
        }
      }
      await listen(3);
      const steps = media.sources.slice(1).map((id, i) => ((id - media.sources[i]) + count) % count);
      expect(steps.filter((step) => step !== 1)).toEqual([]);
      expect(media.sources).toHaveLength(31);
    });
  });
});

describe('PlayerProvider when the next song is shorter than where the last one stopped', () => {
  async function session(press: 'finish' | 'next') {
    media.quirks.carryPosition = true;
    // Song 1 is long, song 2 is short: Android would start song 2 past its own end.
    media.lengths = { 1: 240, 2: 150, 3: 200, 4: 200 };
    await start(4, { shuffle: false, repeat: 'all' });
    if (press === 'finish') {
      await listenToEnd();
    } else {
      await listen(230);
      tick(500);
      await act(async () => {
        player.next();
      });
    }
    await listen(20);
  }

  it('plays song 2 from the start after song 1 finishes, instead of jumping to song 3', async () => {
    await session('finish');
    expect(media.sources).toEqual([1, 2]);
    expect(media.trackId).toBe(2);
    expect(media.time).toBeLessThan(25);
  });

  it('plays song 2 from the start after Next late in song 1, instead of jumping to song 3', async () => {
    await session('next');
    expect(media.sources).toEqual([1, 2]);
    expect(media.trackId).toBe(2);
    expect(media.time).toBeLessThan(25);
  });
});

describe('PlayerProvider with songs of different lengths over a long session', () => {
  [false, true].forEach((shuffle) => {
    it(`plays every chosen song instead of skipping past short ones (shuffle ${shuffle ? 'on' : 'off'})`, async () => {
      Object.assign(media.quirks, { carryPosition: true, staleEndedOnSrc: true, earlyPlaying: true, slowRestart: true });
      const count = 25;
      // Mix of long and short songs, deterministic so failures are repeatable.
      media.lengths = {};
      for (let id = 1; id <= count; id += 1) media.lengths[id] = 90 + ((id * 53) % 220);
      await start(count, { shuffle, repeat: 'all' });
      const heardSeconds: Record<number, number> = {};
      for (let i = 0; i < 20; i += 1) {
        const id = media.trackId;
        const before = media.time;
        if (i % 3 === 2) {
          // eslint-disable-next-line no-await-in-loop
          await listen(Math.max(1, media.lengthOf(id) - 3));
          tick(500);
          // eslint-disable-next-line no-await-in-loop
          await act(async () => {
            player.next();
          });
        } else {
          // eslint-disable-next-line no-await-in-loop
          await listenToEnd();
        }
        heardSeconds[id] = Math.max(heardSeconds[id] || 0, media.lengthOf(id) - before);
      }
      // Each song the player moved to got played, not bounced past on arrival.
      const changes = media.sources.length - 1;
      expect(changes).toBe(20);
      // In order: every move is one step forward. Shuffled: no song comes up twice.
      const steps = media.sources.slice(1).map((id, i) => ((id - media.sources[i]) + count) % count);
      const problems = shuffle
        ? media.sources.length - new Set(media.sources).size
        : steps.filter((step) => step !== 1).length;
      expect(problems).toBe(0);
    });
  });
});

describe('PlayerProvider Previous right after a song change', () => {
  [
    ['position carried over', { carryPosition: true }],
    ['early seek ignored', { ignoreEarlySeek: true }],
  ].forEach(([name, quirks]) => it(`goes back to the earlier song while Android still reports the old position (${name})`, async () => {
    Object.assign(media.quirks, quirks);
    await start(4, { shuffle: false, repeat: 'all' });
    await listen(170);
    tick(500);
    await act(async () => {
      player.next();
    });
    await flush();
    expect(media.trackId).toBe(2);
    // The new song has not loaded yet; the element still shows 2:50.
    tick(1500);
    await act(async () => {
      player.prev();
    });
    await listen(2);
    expect(media.trackId).toBe(1);
  }));
});

describe('PlayerProvider when the connection fails', () => {
  it('only shows playing once the song is actually playing', async () => {
    await start(3, { shuffle: false, repeat: 'all' });
    expect(media.paused).toBe(false);
    expect(player.playing).toBe(false);

    await listen(2);
    expect(player.playing).toBe(true);
  });

  it('stops, explains, and picks up where it stopped when play is pressed', async () => {
    await start(3, { shuffle: false, repeat: 'all' });
    await listen(60);
    expect(player.playing).toBe(true);

    media.failNetwork();
    await flush();
    expect(player.playing).toBe(false);
    expect(media.paused).toBe(true);
    expect(player.playbackError).toMatch(/connection/i);
    expect(media.trackId).toBe(1);

    tick(3000);
    await act(async () => {
      player.toggle();
    });
    await listen(2);
    expect(media.sources).toEqual([1, 1]);
    expect(media.time).toBeGreaterThanOrEqual(59);
    expect(player.playing).toBe(true);
    expect(player.playbackError).toBeNull();
  });

  it('lets a song that failed before it started be started again from the beginning', async () => {
    await start(3, { shuffle: false, repeat: 'all' });
    media.failNetwork(4);
    await flush();
    expect(player.playing).toBe(false);
    expect(player.playbackError).toMatch(/connection/i);

    tick(3000);
    await act(async () => {
      player.toggle();
    });
    await listen(3);
    expect(media.sources).toEqual([1, 1]);
    expect(media.time).toBeLessThan(5);
    expect(player.playing).toBe(true);
  });

  it('does not skip to another song after a failure', async () => {
    await start(3, { shuffle: false, repeat: 'all' });
    await listen(30);
    media.failNetwork();
    await flush();
    tick(60_000);
    await flush();
    expect(media.sources).toEqual([1]);
    expect(player.current && player.current.id).toBe(1);
  });

  it('keeps the play button meaning play while a song is still loading', async () => {
    await start(3, { shuffle: false, repeat: 'all' });
    const calls = media.playCalls;
    tick(5000);
    await act(async () => {
      player.toggle();
    });
    await flush();
    expect(media.paused).toBe(false);
    expect(media.playCalls).toBeGreaterThan(calls);
    expect(player.playbackError).toBeNull();
  });

  it('gives up on a load that never starts and says so', async () => {
    jest.useFakeTimers('legacy');
    try {
      await start(3, { shuffle: false, repeat: 'all' });
      await act(async () => {
        jest.advanceTimersByTime(19_000);
      });
      expect(player.playbackError).toBeNull();
      await act(async () => {
        jest.advanceTimersByTime(2_000);
      });
      await flush();
      expect(player.playbackError).toMatch(/too long/i);
      expect(media.paused).toBe(true);
      expect(player.playing).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('does not time out a song that is playing normally', async () => {
    jest.useFakeTimers('legacy');
    try {
      await start(3, { shuffle: false, repeat: 'all' });
      await listen(2);
      await act(async () => {
        jest.advanceTimersByTime(60_000);
      });
      await listen(2);
      expect(player.playbackError).toBeNull();
      expect(player.playing).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('can be dismissed, and play still retries the song afterwards', async () => {
    await start(3, { shuffle: false, repeat: 'all' });
    await listen(40);
    media.failNetwork();
    await flush();
    await act(async () => {
      player.dismissPlaybackError();
    });
    expect(player.playbackError).toBeNull();

    tick(3000);
    await act(async () => {
      player.toggle();
    });
    await listen(2);
    expect(media.sources).toEqual([1, 1]);
    expect(media.time).toBeGreaterThanOrEqual(39);
    expect(player.playing).toBe(true);
  });
});

describe('PlayerProvider when Android loses the rewind of a carried-over song', () => {
  async function session(press: 'finish' | 'next') {
    Object.assign(media.quirks, { carryPosition: true, lostRewind: true });
    media.lengths = { 1: 240, 2: 150, 3: 200, 4: 200, 5: 120, 6: 200 };
    await start(6, { shuffle: false, repeat: 'all' });
    if (press === 'finish') {
      await listenToEnd();
    } else {
      await listen(230);
      tick(500);
      await act(async () => {
        player.next();
      });
    }
    await listen(20);
  }

  it('does not jump past the next song when the last one finished', async () => {
    await session('finish');
    expect(media.sources.slice(0, 2)).toEqual([1, 2]);
    expect(media.sources).not.toContain(3);
    expect(media.trackId).toBe(2);
    expect(media.paused).toBe(false);
  });

  it('does not jump past the next song after Next', async () => {
    await session('next');
    expect(media.sources).not.toContain(3);
    expect(media.trackId).toBe(2);
    expect(media.paused).toBe(false);
  });

  it('keeps playing every song in order over a long session', async () => {
    Object.assign(media.quirks, { carryPosition: true, lostRewind: true, staleEndedOnSrc: true });
    const count = 20;
    media.lengths = {};
    for (let id = 1; id <= count; id += 1) media.lengths[id] = 90 + ((id * 53) % 220);
    await start(count, { shuffle: false, repeat: 'all' });
    for (let i = 0; i < 15; i += 1) {
      if (i % 3 === 2) {
        await listen(Math.max(1, media.lengthOf(media.trackId) - 3));
        tick(500);
        await act(async () => {
          player.next();
        });
      } else {
        await listenToEnd();
      }
    }
    await listen(3);
    const ids = media.sources.filter((id, i) => i === 0 || id !== media.sources[i - 1]);
    const steps = ids.slice(1).map((id, i) => ((id - ids[i]) + count) % count);
    expect(steps.filter((step) => step !== 1)).toEqual([]);
    expect(ids).toHaveLength(16);
  });
});

describe('PlayerProvider pause button while a song buffers mid-way', () => {
  it('pauses instead of restarting playback', async () => {
    await start(3, { shuffle: false, repeat: 'all' });
    await listen(30);
    expect(player.playing).toBe(true);

    // The connection hiccups: the element reports it is waiting for data.
    media.queue.push('waiting');
    await flush();
    expect(player.playing).toBe(true);

    tick(1000);
    await act(async () => {
      player.toggle();
    });
    await flush();
    expect(media.paused).toBe(true);
    expect(player.playing).toBe(false);
  });
});

describe('PlayerProvider when a song is picked up close to its end', () => {
  it('moves on after a song retried near its end finishes, instead of replaying it', async () => {
    await start(3, { shuffle: false, repeat: 'all' });
    await listen(178.5);
    media.failNetwork();
    await flush();

    tick(3000);
    await act(async () => {
      player.toggle();
    });
    await listen(1);
    expect(media.sources).toEqual([1, 1]);
    expect(media.time).toBeGreaterThan(178);
    await listen(0.5);
    await listen(3);
    expect(media.sources).toEqual([1, 1, 2]);
    expect(media.time).toBeLessThan(10);
  });

  it('moves on after a restored song resumed near its end finishes, instead of replaying it', async () => {
    window.localStorage.setItem('audiochest.playback', JSON.stringify({
      sessionKey: 'https://music.test|a@b.c|t',
      queue: tracks(3),
      index: 0,
      position: 178.5,
      duration: SONG_SECONDS,
      wasPlaying: false,
      interrupted: false,
      history: [],
      updatedAt: now,
    }));
    window.localStorage.setItem('audiochest.shuffle', '0');
    window.localStorage.setItem('audiochest.repeat', 'all');
    render(<PlayerProvider><Probe /></PlayerProvider>);
    await flush();
    expect(media.trackId).toBe(1);
    media.loadMetadata();
    await flush();
    expect(media.time).toBeGreaterThan(178);

    tick(3000);
    await act(async () => {
      player.toggle();
    });
    await listen(1);
    await listen(0.5);
    await listen(3);
    expect(media.sources).toEqual([1, 2]);
    expect(media.time).toBeLessThan(10);
  });
});

describe('PlayerProvider resuming at a position while the old song is still reported', () => {
  it('keeps the resume point when a leftover timeupdate arrives before the new metadata', async () => {
    await start(3, { shuffle: false, repeat: 'all' });
    await listen(60);
    media.failNetwork();
    await flush();

    tick(2000);
    await act(async () => {
      player.toggle();
    });
    // Android still reports the old song's length when this arrives.
    media.queue.push('timeupdate');
    await listen(2);
    expect(media.sources).toEqual([1, 1]);
    expect(media.time).toBeGreaterThanOrEqual(59);
    expect(player.playing).toBe(true);
  });
});

describe('PlayerProvider when the listener seeks before the next song has loaded', () => {
  it('does not jump past the next song when Android carries the old position over', async () => {
    Object.assign(media.quirks, { carryPosition: true, lostRewind: true });
    media.lengths = { 1: 240, 2: 150, 3: 200, 4: 200 };
    await start(4, { shuffle: false, repeat: 'all' });
    await listen(230);
    tick(500);
    await act(async () => {
      player.next();
    });
    await flush();
    expect(media.trackId).toBe(2);
    // Song 2 has not loaded yet when the seek arrives.
    tick(100);
    await act(async () => {
      player.seek(10);
    });
    await listen(20);
    expect(media.sources).not.toContain(3);
    expect(media.trackId).toBe(2);
    expect(media.paused).toBe(false);
  });

  it('still applies a seek made before a song has loaded', async () => {
    await start(3, { shuffle: false, repeat: 'all' });
    tick(100);
    await act(async () => {
      player.seek(60);
    });
    await listen(5);
    expect(media.trackId).toBe(1);
    expect(media.time).toBeGreaterThanOrEqual(60);
    expect(media.time).toBeLessThan(70);
    expect(player.playing).toBe(true);
  });
});

describe('PlayerProvider Next pressed just as a song ends on its own', () => {
  it('does not also skip the song that just started', async () => {
    await start(5, { shuffle: false, repeat: 'all' });
    await listen(SONG_SECONDS);
    expect(media.trackId).toBe(2);
    // The press was aimed at song 1, which finished a moment earlier.
    tick(200);
    await act(async () => {
      player.next();
    });
    await listen(5);
    expect(media.sources).toEqual([1, 2]);
    expect(media.paused).toBe(false);
  });

  it('only swallows one press, so a second one still skips', async () => {
    await start(5, { shuffle: false, repeat: 'all' });
    await listen(SONG_SECONDS);
    tick(200);
    await act(async () => {
      player.next();
    });
    tick(400);
    await act(async () => {
      player.next();
    });
    await listen(5);
    expect(media.sources).toEqual([1, 2, 3]);
  });

  it('keeps a deliberate quick double press mid-song as two skips', async () => {
    await start(5, { shuffle: false, repeat: 'all' });
    await listen(30);
    await act(async () => {
      player.next();
    });
    tick(400);
    await act(async () => {
      player.next();
    });
    await listen(5);
    expect(media.sources).toEqual([1, 2, 3]);
  });
});

describe('PlayerProvider with a notification command left pending on the native side', () => {
  it('does not replay an already-seen Next when the app comes back to the front', async () => {
    mockNative.enabled = true;
    // The plugin listener is not registered natively yet, so the command
    // reaches the page through the bridge and is queued as pending as well.
    mockNative.listening = false;
    await start(5, { shuffle: false, repeat: 'all' });
    await listen(SONG_SECONDS);
    expect(media.trackId).toBe(2);
    // Next from the notification lands right after the automatic change and is ignored.
    tick(300);
    await act(async () => {
      nativeDispatch('nexttrack');
    });
    await listen(60);
    expect(media.sources).toEqual([1, 2]);

    await act(async () => {
      mockNative.appListeners.forEach((listener) => listener({ isActive: true }));
    });
    await listen(5);
    expect(media.sources).toEqual([1, 2]);
    expect(mockNative.pending).toBeNull();
  });

  it('still runs a pending command the page never saw', async () => {
    mockNative.enabled = true;
    await start(5, { shuffle: false, repeat: 'all' });
    await listen(30);
    mockNative.pending = 'nexttrack';
    await act(async () => {
      mockNative.appListeners.forEach((listener) => listener({ isActive: true }));
    });
    await listen(5);
    expect(media.sources).toEqual([1, 2]);
  });
});

describe('PlayerProvider with a notification command queued while the app was closed', () => {
  function saveSession() {
    window.localStorage.setItem('audiochest.playback', JSON.stringify({
      sessionKey: 'https://music.test|a@b.c|t',
      queue: tracks(4),
      index: 0,
      position: 0,
      duration: SONG_SECONDS,
      wasPlaying: false,
      interrupted: false,
      history: [],
      updatedAt: now,
    }));
    window.localStorage.setItem('audiochest.shuffle', '0');
    window.localStorage.setItem('audiochest.repeat', 'all');
  }

  it('runs a Next tapped moments before the app launched', async () => {
    mockNative.enabled = true;
    mockNative.pending = 'nexttrack';
    mockNative.pendingAgeMs = 4000;
    saveSession();
    render(<PlayerProvider><Probe /></PlayerProvider>);
    await listen(5);
    expect(media.trackId).toBe(2);
    expect(media.paused).toBe(false);
    expect(mockNative.pending).toBeNull();
  });

  it('drops a Next that was queued long before the app was opened', async () => {
    mockNative.enabled = true;
    mockNative.pending = 'nexttrack';
    mockNative.pendingAgeMs = 10 * 60 * 1000;
    saveSession();
    render(<PlayerProvider><Probe /></PlayerProvider>);
    await flush();
    await flush();
    expect(media.sources).toEqual([1]);
    expect(media.paused).toBe(true);
    expect(mockNative.pending).toBeNull();
  });

  it('drops an old pending command when the app comes back to the front', async () => {
    mockNative.enabled = true;
    await start(5, { shuffle: false, repeat: 'all' });
    await listen(30);
    mockNative.pending = 'nexttrack';
    mockNative.pendingAgeMs = 10 * 60 * 1000;
    await act(async () => {
      mockNative.appListeners.forEach((listener) => listener({ isActive: true }));
    });
    await listen(5);
    expect(media.sources).toEqual([1]);
    expect(mockNative.pending).toBeNull();
  });
});

describe('PlayerProvider shuffle starting a new cycle', () => {
  it('does not bring the song that just finished straight back', async () => {
    const count = 4;
    const random = jest.spyOn(Math, 'random').mockReturnValue(0);
    await start(count, { shuffle: true, repeat: 'all' });
    const heard = [media.trackId];
    for (let i = 0; i < 9; i += 1) {
      // After the first pick of the second cycle, favour the highest song,
      // which is the one that closed the first cycle.
      if (heard.length === count + 1) random.mockReturnValue(0.99);
      await listenToEnd();
      await listen(1);
      heard.push(media.trackId);
    }
    expect(heard.slice(0, count)).toEqual([1, 2, 3, 4]);
    const gaps: number[] = [];
    heard.forEach((id, i) => {
      const earlier = heard.lastIndexOf(id, i - 1);
      if (i > 0 && earlier >= 0) gaps.push(i - earlier - 1);
    });
    // At least count - 2 other songs play before any song comes back.
    expect(gaps.filter((gap) => gap < count - 2)).toEqual([]);
  });
});

describe('PlayerProvider Previous on a song that failed', () => {
  it('starts the song from the beginning when play is pressed afterwards', async () => {
    await start(3, { shuffle: false, repeat: 'all' });
    await listen(60);
    media.failNetwork();
    await flush();
    expect(player.playbackError).toMatch(/connection/i);

    tick(2000);
    await act(async () => {
      player.prev();
    });
    await flush();
    tick(2000);
    await act(async () => {
      player.toggle();
    });
    await listen(2);
    expect(media.sources).toEqual([1, 1]);
    expect(media.time).toBeLessThan(5);
    expect(player.playing).toBe(true);
  });
});

describe('PlayerProvider playback log', () => {
  it('records why each song changed without exposing the audio URL', async () => {
    // eslint-disable-next-line global-require
    const log = require('./playbackLog');
    log.clearPlaybackLog();
    await start(3, { shuffle: false, repeat: 'all' });
    await listenToEnd();
    await listen(2);
    const lines: string[] = log.readPlaybackLog();
    expect(lines.some((line) => / pick index=0/.test(line))).toBe(true);
    expect(lines.some((line) => / ended verdict=advance .*id=1/.test(line))).toBe(true);
    expect(lines.some((line) => / advance-after-end from=0 to=1/.test(line))).toBe(true);
    expect(lines.join('\n')).not.toMatch(/token|https?:/);
  });
});

describe('PlayerProvider when the two copies of a command arrive far apart', () => {
  async function run(copy: () => void) {
    await act(async () => { copy(); });
  }

  it('moves one song per Next with the delays recorded on a phone in the background', async () => {
    mockNative.enabled = true;
    await start(12, { shuffle: false, repeat: 'all' });
    await listen(170);
    // Seconds from bridge copy to plugin copy, then to the next press.
    const presses = [[2.5, 1.4], [1.4, 2.8], [1.7, 2.1], [1.6, 3], [2.4, 3], [1.6, 20]];
    for (let i = 0; i < presses.length; i += 1) {
      const next = nativeCommand('nexttrack');
      await run(next.bridge);
      await listen(presses[i][0]);
      await run(next.plugin);
      await listen(presses[i][1]);
    }
    expect(media.sources).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it('moves one song when the plugin copy is the first to arrive', async () => {
    mockNative.enabled = true;
    await start(5, { shuffle: false, repeat: 'all' });
    await listen(60);
    const next = nativeCommand('nexttrack');
    await run(next.plugin);
    await listen(2.5);
    await run(next.bridge);
    await listen(5);
    expect(media.sources).toEqual([1, 2]);
  });

  it('counts two real presses whose copies overlap as two', async () => {
    mockNative.enabled = true;
    await start(6, { shuffle: false, repeat: 'all' });
    await listen(60);
    const first = nativeCommand('nexttrack');
    const second = nativeCommand('nexttrack');
    await run(first.bridge);
    await listen(1.5);
    await run(second.bridge);
    await listen(1.5);
    await run(first.plugin);
    await listen(1.5);
    await run(second.plugin);
    await listen(5);
    expect(media.sources).toEqual([1, 2, 3]);
  });

  it('goes back one song per Previous', async () => {
    mockNative.enabled = true;
    await start(6, { shuffle: false, repeat: 'all' });
    await listen(SONG_SECONDS);
    await listen(SONG_SECONDS);
    await listen(1);
    expect(media.trackId).toBe(3);
    const previous = nativeCommand('previoustrack');
    await run(previous.bridge);
    await listen(2);
    await run(previous.plugin);
    await listen(5);
    expect(media.trackId).toBe(2);
  });

  it('does not pause again after the listener has pressed play', async () => {
    mockNative.enabled = true;
    await start(5, { shuffle: false, repeat: 'all' });
    await listen(60);
    const pause = nativeCommand('pause');
    await run(pause.bridge);
    expect(media.paused).toBe(true);
    tick(1000);
    const play = nativeCommand('play');
    await run(play.bridge);
    await listen(2);
    await run(pause.plugin);
    await run(play.plugin);
    await listen(5);
    expect(media.paused).toBe(false);
    expect(media.sources).toEqual([1]);
  });

  it('runs a queued Next once when its page copy shows up after the app is opened', async () => {
    mockNative.enabled = true;
    mockNative.listening = false;
    await start(5, { shuffle: false, repeat: 'all' });
    await listen(60);
    const next = nativeCommand('nexttrack');
    await run(() => mockNative.appListeners.forEach((listener) => listener({ isActive: true })));
    await listen(2);
    await run(next.bridge);
    await listen(5);
    expect(media.sources).toEqual([1, 2]);
  });
});

describe('PlayerProvider with songs added to Up next', () => {
  const extra = (id: number): Track => ({ id, title: `Queued ${id}` });

  async function queue(track: Track, playNext = false) {
    await act(async () => {
      player.addToQueue(track, playNext);
    });
  }

  async function pressNext() {
    tick(2000);
    await act(async () => {
      player.next();
    });
    await listen(5);
  }

  it('plays queued songs when the current one ends, then carries on in the list', async () => {
    await start(5, { shuffle: false, repeat: 'all' });
    await listen(30);
    await queue(extra(9));
    await queue(extra(8));
    await listenToEnd();
    await listenToEnd();
    await listenToEnd();
    await listen(5);
    expect(media.sources).toEqual([1, 9, 8, 2]);
    expect(player.upNext).toEqual([]);
    expect(player.queue.map((track) => track.id)).toEqual([1, 2, 3, 4, 5]);
  });

  it('plays a song queued with play next before the others', async () => {
    await start(5, { shuffle: false, repeat: 'all' });
    await listen(30);
    await queue(extra(9));
    await queue(extra(8), true);
    expect(player.upNext.map((track) => track.id)).toEqual([8, 9]);
    await pressNext();
    await pressNext();
    await pressNext();
    expect(media.sources).toEqual([1, 8, 9, 2]);
  });

  it('goes back to random songs from the list after the queue when shuffle is on', async () => {
    await start(6, { shuffle: true, repeat: 'all' });
    await listen(30);
    const first = media.trackId;
    await queue(extra(9));
    await listenToEnd();
    expect(media.trackId).toBe(9);
    expect(player.playingFromUpNext).toBe(true);
    for (let i = 0; i < 5; i += 1) await listenToEnd();
    const afterQueue = media.sources.slice(2);
    // Every other song in the list plays once, without the first one coming back.
    expect(afterQueue).toHaveLength(5);
    expect(new Set(afterQueue).size).toBe(5);
    expect(afterQueue).not.toContain(first);
    expect(afterQueue).not.toContain(9);
    expect(player.playingFromUpNext).toBe(false);
  });

  it('still plays the queue at the end of the list with repeat off', async () => {
    await start(2, { shuffle: false, repeat: 'off' });
    await listenToEnd();
    expect(media.trackId).toBe(2);
    await queue(extra(9));
    await listenToEnd();
    await listen(5);
    expect(media.sources).toEqual([1, 2, 9]);
    await listenToEnd();
    expect(media.sources).toEqual([1, 2, 9]);
    expect(media.paused).toBe(true);
  });

  it('goes back to the song the queue interrupted on Previous', async () => {
    await start(5, { shuffle: false, repeat: 'all' });
    await listenToEnd();
    expect(media.trackId).toBe(2);
    await queue(extra(9));
    tick(2000);
    await act(async () => {
      player.next();
    });
    await listen(1);
    expect(media.trackId).toBe(9);
    await act(async () => {
      player.prev();
    });
    await listen(5);
    expect(media.trackId).toBe(2);
    expect(player.queue.map((track) => track.id)).toEqual([1, 2, 3, 4, 5]);
    await pressNext();
    expect(media.trackId).toBe(3);
  });

  it('keeps the queue when another song is picked from a list', async () => {
    await start(5, { shuffle: false, repeat: 'all' });
    await listen(30);
    await queue(extra(9));
    await act(async () => {
      player.playTracks(tracks(5), 3);
    });
    await listen(30);
    expect(media.trackId).toBe(4);
    await pressNext();
    expect(media.trackId).toBe(9);
  });

  it('starts a queued song straight away when nothing is playing', async () => {
    render(<PlayerProvider><Probe /></PlayerProvider>);
    await flush();
    await queue(extra(9));
    await listen(5);
    expect(media.sources).toEqual([9]);
    expect(player.upNext).toEqual([]);
  });

  it('can remove a song from the queue or clear it', async () => {
    await start(5, { shuffle: false, repeat: 'all' });
    await listen(30);
    await queue(extra(9));
    await queue(extra(8));
    await queue(extra(7));
    await act(async () => {
      player.removeFromQueue(1);
    });
    expect(player.upNext.map((track) => track.id)).toEqual([9, 7]);
    await act(async () => {
      player.clearQueue();
    });
    await pressNext();
    expect(media.sources).toEqual([1, 2]);
  });

  it('keeps Up next and the place in the list after the app restarts', async () => {
    await start(5, { shuffle: false, repeat: 'all' });
    await listenToEnd();
    await queue(extra(9));
    await queue(extra(8));
    await pressNext();
    expect(media.trackId).toBe(9);
    await listen(30);
    cleanup();

    media = new FakeMedia();
    render(<PlayerProvider><Probe /></PlayerProvider>);
    await flush();
    await listen(1);
    expect(media.trackId).toBe(9);
    expect(player.upNext.map((track) => track.id)).toEqual([8]);
    await act(async () => {
      player.toggle();
    });
    await listenToEnd();
    await listenToEnd();
    await listen(5);
    expect(media.sources).toEqual([9, 8, 3]);
  });
});
