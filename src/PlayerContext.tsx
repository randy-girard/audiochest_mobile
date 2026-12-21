import { Plugins } from '@capacitor/core';
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useAuth } from './AuthContext';
import {
  applyWebMediaSession,
  bindWebMediaSession,
  createCommandFilter,
  getMediaSession,
  isNativeAndroid,
  listenNativeNowPlaying,
  nowPlayingInfo,
  NowPlayingAction,
  NowPlayingHandlers,
  pullPendingNowPlaying,
  reportedPlaying,
  updateNativeNowPlaying,
} from './nowPlaying';
import { RepeatMode, cycleRepeatMode, nextIndexOnEnd, sameTrackQueue } from './playerAdvance';
import {
  addToUpNext,
  listWithoutQueued,
  removeFromUpNext,
  startQueuedTrack,
} from './playerUpNext';
import {
  applyPendingSeek as resolvePendingSeek,
  decideSongEnd,
  isDuplicateTransport,
  shouldApplyRemoteTransport,
  shouldIgnoreInterrupt,
  shouldIgnoreRemoteSkip,
  shouldRestorePlayback,
  shouldRewindStalePosition,
} from './playbackLifecycle';
import { dispatchPlayback, PlaybackController, PlaybackEffect } from './playbackSession';
import {
  failureFromMediaError,
  isPlaybackProgress,
  PlaybackFailure,
  resumePointAfterFailure,
  STALL_TIMEOUT_MS,
  stalledFailure,
} from './playbackFailure';
import { logPlayback } from './playbackLog';
import { previousFromHistory, pushPlayHistory } from './playerHistory';
import {
  clearPlaybackSnapshot,
  readPlaybackSnapshot,
  resumePosition,
  snapshotFromPlayer,
  writePlaybackSnapshot,
} from './playbackResume';
import { Track } from './types';
import { displayTitle } from './utils';

const SHUFFLE_KEY = 'audiochest.shuffle';
const REPEAT_KEY = 'audiochest.repeat';

function readShuffle(): boolean {
  try {
    const raw = window.localStorage.getItem(SHUFFLE_KEY);
    if (raw === '0') return false;
    if (raw === '1') return true;
  } catch (error) {
    // Ignore storage errors and default to shuffle on, like the web player.
  }
  return true;
}

function readRepeat(): RepeatMode {
  try {
    const raw = window.localStorage.getItem(REPEAT_KEY);
    if (raw === 'off' || raw === 'all' || raw === 'one') return raw;
  } catch (error) {
    // Ignore storage errors and default to cycling the current queue.
  }
  return 'all';
}

function persist(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value);
  } catch (error) {
    // Ignore storage errors; the setting still works for this session.
  }
}

interface PlayerContextValue {
  queue: Track[];
  index: number;
  playing: boolean;
  current?: Track;
  title: string;
  currentTime: number;
  duration: number;
  shuffle: boolean;
  repeat: RepeatMode;
  playTracks: (tracks: Track[], startIndex?: number) => void;
  /** Songs queued by hand; they play before the list carries on. */
  upNext: Track[];
  /** The current song came from Up next rather than the list being played. */
  playingFromUpNext: boolean;
  /** Queue a song after the others, or (playNext) before them. */
  addToQueue: (track: Track, playNext?: boolean) => void;
  removeFromQueue: (position: number) => void;
  clearQueue: () => void;
  toggle: () => void;
  next: () => void;
  prev: () => void;
  seek: (seconds: number) => void;
  toggleShuffle: () => void;
  cycleRepeat: () => void;
  stop: () => void;
  /** Set when the current song failed to load or play; cleared once it plays. */
  playbackError: string | null;
  dismissPlaybackError: () => void;
}

const PlayerContext = createContext<PlayerContextValue | undefined>(undefined);

export const PlayerProvider: React.FC = ({ children }) => {
  const { client, session } = useAuth();
  const sessionKey = session ? `${session.server}|${session.email}|${session.token}` : '';
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [queue, setQueue] = useState<Track[]>([]);
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [shuffle, setShuffle] = useState(readShuffle);
  const [repeat, setRepeat] = useState<RepeatMode>(readRepeat);
  const queueRef = useRef<Track[]>([]);
  const indexRef = useRef(0);
  const shuffleRef = useRef(shuffle);
  const repeatRef = useRef(repeat);
  const playedRef = useRef<Set<number>>(new Set());
  const historyRef = useRef<number[]>([]);
  const [upNext, setUpNext] = useState<Track[]>([]);
  const upNextRef = useRef<Track[]>([]);
  // Set while a song from Up next plays (appended to the list): the list
  // position to carry on from afterwards.
  const queuedFromRef = useRef<number | null>(null);
  const [playingFromUpNext, setPlayingFromUpNext] = useState(false);
  const loadRef = useRef<(tracks: Track[], start: number, autoplay: boolean, position?: number) => void>(() => undefined);
  const handlersRef = useRef<NowPlayingHandlers>({
    play: () => undefined,
    pause: () => undefined,
    interrupt: () => undefined,
    next: () => undefined,
    previous: () => undefined,
    seek: () => undefined,
    seekBy: () => undefined,
    stop: () => undefined,
  });
  const lastNativeAt = useRef(0);
  const lastNativeSig = useRef('');
  const sessionRef = useRef(new PlaybackController());
  const dispatchRef = useRef<(effects: PlaybackEffect[]) => void>(() => undefined);
  const syncNowPlayingRef = useRef<(force?: boolean) => void>(() => undefined);
  const persistSnapshotRef = useRef<(force?: boolean) => void>(() => undefined);
  const sessionKeyRef = useRef(sessionKey);
  const clientRef = useRef(client);
  const pendingSeekRef = useRef(0);
  const interruptedRef = useRef(false);
  const lastPersistAt = useRef(0);
  const pendingPlayRef = useRef(false);
  const pendingRemoteRef = useRef<NowPlayingAction | null>(null);
  const restoredKeyRef = useRef('');
  const playRetryTimer = useRef(0);
  const lastPlayCommandAt = useRef(0);
  const lastPauseCommandAt = useRef(0);
  const lastTrackChangeAt = useRef(0);
  const lastLocalNextAt = useRef(0);
  // When a song last ended on its own and the queue moved on by itself.
  const lastAutoAdvanceAt = useRef(0);
  const startAtZeroRef = useRef(false);
  const carriedEndRestartsRef = useRef(0);
  // When the current song first became audible, and whether the listener seeked in it.
  const audibleSinceRef = useRef(0);
  const userSeekedRef = useRef(false);
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  // The element is really producing sound (not just asked to play).
  const audiblePlayingRef = useRef(false);
  // What the play/pause button currently shows.
  const shownPlayingRef = useRef(false);
  shownPlayingRef.current = playing;
  const lastProgressTimeRef = useRef(0);
  const stallTimerRef = useRef(0);
  // The song that failed and where to pick it up again when play is pressed.
  const failedRef = useRef<{ index: number; position: number } | null>(null);
  const failRef = useRef<(failure: PlaybackFailure) => void>(() => undefined);

  useEffect(() => {
    sessionKeyRef.current = sessionKey;
  }, [sessionKey]);

  useEffect(() => {
    clientRef.current = client;
  }, [client]);

  useEffect(() => {
    queueRef.current = queue;
  }, [queue]);

  useEffect(() => {
    indexRef.current = index;
  }, [index]);

  useEffect(() => {
    shuffleRef.current = shuffle;
  }, [shuffle]);

  useEffect(() => {
    repeatRef.current = repeat;
  }, [repeat]);

  const persistSnapshot = useCallback((force = false) => {
    const key = sessionKeyRef.current;
    if (!key) return;
    const now = Date.now();
    if (!force && now - lastPersistAt.current < 1500) return;
    const items = queueRef.current;
    const audio = audioRef.current;
    const holdingStart = startAtZeroRef.current && !sessionRef.current.hasStarted;
    const snapshot = snapshotFromPlayer({
      sessionKey: key,
      queue: items,
      index: indexRef.current,
      position: holdingStart ? 0 : (audio ? audio.currentTime || 0 : 0),
      duration: holdingStart ? 0 : (audio && Number.isFinite(audio.duration) ? audio.duration : 0),
      wasPlaying: sessionRef.current.wantPlaying || interruptedRef.current,
      interrupted: interruptedRef.current,
      history: historyRef.current,
      upNext: upNextRef.current,
      queuedFrom: queuedFromRef.current,
      updatedAt: now,
    });
    if (!snapshot) return;
    lastPersistAt.current = now;
    writePlaybackSnapshot(window.localStorage, snapshot);
  }, []);

  persistSnapshotRef.current = persistSnapshot;

  const syncTimes = useCallback((audio: HTMLAudioElement) => {
    const holdingStart = startAtZeroRef.current && !sessionRef.current.hasStarted;
    const nextDuration = holdingStart ? 0 : (Number.isFinite(audio.duration) ? audio.duration : 0);
    setCurrentTime(holdingStart ? 0 : (audio.currentTime || 0));
    setDuration(nextDuration);
  }, []);

  const applyPendingSeek = useCallback((audio: HTMLAudioElement) => {
    const seekTo = pendingSeekRef.current;
    // Until the new song's own metadata arrives, Android can still report the
    // previous song's length; seeking against that loses the resume point.
    if (!sessionRef.current.metadataReady) return;
    const duration = Number.isFinite(audio.duration) ? audio.duration : 0;
    const resolved = resolvePendingSeek(audio.currentTime || 0, seekTo, duration);
    pendingSeekRef.current = resolved.pending;
    if (!(seekTo > 0) || resolved.pending > 0) return;
    if (Math.abs((audio.currentTime || 0) - resolved.time) > 0.25) {
      audio.currentTime = resolved.time;
    }
    setCurrentTime(audio.currentTime || 0);
  }, []);

  const clearPlayRetry = useCallback(() => {
    if (!playRetryTimer.current) return;
    window.clearTimeout(playRetryTimer.current);
    playRetryTimer.current = 0;
  }, []);

  dispatchRef.current = (effects) => {
    dispatchPlayback(sessionRef.current, effects, audioRef.current, {
      // The button only shows "playing" once sound is actually coming out, so a
      // song that is still loading (or never loads) can be started again.
      showPlaying: () => setPlaying(audiblePlayingRef.current),
      showPaused: () => {
        audiblePlayingRef.current = false;
        setPlaying(false);
      },
      schedule: (generation, delay) => {
        clearPlayRetry();
        const run = () => {
          playRetryTimer.current = 0;
          dispatchRef.current(sessionRef.current.onRetry(generation));
        };
        if (delay <= 0) {
          queueMicrotask(run);
          return;
        }
        playRetryTimer.current = window.setTimeout(run, delay);
      },
    });
  };

  const currentId = () => {
    const track = queueRef.current[indexRef.current];
    return track ? track.id : 0;
  };

  const clearStallWatch = useCallback(() => {
    if (!stallTimerRef.current) return;
    window.clearTimeout(stallTimerRef.current);
    stallTimerRef.current = 0;
  }, []);

  const armStallWatch = useCallback(() => {
    clearStallWatch();
    stallTimerRef.current = window.setTimeout(() => {
      stallTimerRef.current = 0;
      if (!sessionRef.current.wantPlaying || audiblePlayingRef.current) return;
      logPlayback('stalled', { id: currentId(), time: audioRef.current ? audioRef.current.currentTime : 0 });
      failRef.current(stalledFailure());
    }, STALL_TIMEOUT_MS);
  }, [clearStallWatch]);

  const markAudible = useCallback(() => {
    clearStallWatch();
    if (failedRef.current) failedRef.current = null;
    setPlaybackError(null);
    if (!audibleSinceRef.current) audibleSinceRef.current = Date.now();
    if (audiblePlayingRef.current) return;
    audiblePlayingRef.current = true;
    if (sessionRef.current.wantPlaying) setPlaying(true);
  }, [clearStallWatch]);

  const load = useCallback((tracks: Track[], start: number, autoplay: boolean, position = 0) => {
    const api = clientRef.current;
    if (!api) return;
    const playable = tracks.filter((track) => track.id);
    if (!playable.length || start < 0 || start >= playable.length) return;
    const track = playable[start];
    const audio = audioRef.current;
    if (!audio) return;
    interruptedRef.current = false;
    pendingSeekRef.current = position > 0 ? position : 0;
    startAtZeroRef.current = !(position > 0);
    carriedEndRestartsRef.current = 0;
    audibleSinceRef.current = 0;
    // A song picked up part-way (restored, or retried after a failure) may end
    // within moments; that is a real end, not a carried-over one.
    userSeekedRef.current = position > 0;
    audiblePlayingRef.current = false;
    lastProgressTimeRef.current = position > 0 ? position : 0;
    failedRef.current = null;
    setPlaybackError(null);
    if (autoplay) armStallWatch();
    else clearStallWatch();
    // A session restored paused is not a song change a Next could be echoing,
    // so a Next from the notification that launched the app still counts.
    if (autoplay) lastTrackChangeAt.current = Date.now();
    if (autoplay) lastPlayCommandAt.current = Date.now();
    logPlayback('load', {
      index: start,
      id: track.id,
      autoplay,
      from: position > 0 ? position : undefined,
      staleTime: audio.currentTime || 0,
    });
    const effects = sessionRef.current.armLoad(autoplay);
    audio.src = api.audioSrc(track);
    audio.setAttribute('title', displayTitle(track));
    setQueue(playable);
    setIndex(start);
    setCurrentTime(position > 0 ? position : 0);
    setDuration(0);
    queueRef.current = playable;
    indexRef.current = start;
    setPlayingFromUpNext(queuedFromRef.current != null);
    playedRef.current.add(track.id);
    dispatchRef.current(effects);
    persistSnapshotRef.current(true);
    syncNowPlayingRef.current(true);
  }, [armStallWatch, clearStallWatch]);

  loadRef.current = load;

  const replayCurrent = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    startAtZeroRef.current = true;
    lastTrackChangeAt.current = Date.now();
    sessionRef.current.hasStarted = false;
    audibleSinceRef.current = 0;
    userSeekedRef.current = false;
    audio.currentTime = 0;
    setCurrentTime(0);
    interruptedRef.current = false;
    lastPlayCommandAt.current = Date.now();
    dispatchRef.current(sessionRef.current.requestPlay(Date.now()));
  }, []);

  const setUpNextList = useCallback((list: Track[]) => {
    upNextRef.current = list;
    setUpNext(list);
  }, []);

  const playNextFrom = useCallback((fromIndex: number, fromEnded = false) => {
    const all = queueRef.current.filter((track) => track.id);
    if (!all.length) return;
    if (fromEnded && repeatRef.current === 'one') {
      replayCurrent();
      return;
    }
    const queuedFrom = queuedFromRef.current != null && fromIndex === all.length - 1 ? queuedFromRef.current : null;
    // Songs queued by hand come first, whatever shuffle and repeat say.
    const queued = startQueuedTrack({ list: all, index: fromIndex, queuedFrom, upNext: upNextRef.current });
    if (queued) {
      logPlayback(fromEnded ? 'advance-after-end' : 'advance-next', {
        from: fromIndex,
        to: queued.index,
        upNext: true,
      });
      if (queuedFrom == null) historyRef.current = pushPlayHistory(historyRef.current, fromIndex);
      lastAutoAdvanceAt.current = fromEnded ? Date.now() : 0;
      queuedFromRef.current = queued.queuedFrom;
      setUpNextList(queued.upNext);
      loadRef.current(queued.list, queued.index, true);
      return;
    }
    // Back from Up next: carry on in the list from where it was left.
    const items = listWithoutQueued(all, queuedFrom);
    const from = queuedFrom == null ? fromIndex : queuedFrom;
    // Pressing Next always moves on and wraps around, whatever the repeat mode;
    // a song ending on its own follows the repeat mode.
    const repeatMode: RepeatMode = fromEnded ? repeatRef.current : 'all';
    if (shuffleRef.current && repeatMode === 'all') {
      const hasUnplayed = items.some((track, i) => i !== from && !playedRef.current.has(track.id));
      // Starting a new cycle: the song that just played counts as played in
      // it, so it cannot come straight back.
      if (!hasUnplayed) playedRef.current = new Set(all[fromIndex] ? [all[fromIndex].id] : []);
    }
    // Next and automatic advance share one shuffle pool, so every song in the
    // queue plays once before any song repeats.
    const nextIndex = nextIndexOnEnd({
      length: items.length,
      current: from,
      ids: items.map((track) => track.id),
      playedIds: Array.from(playedRef.current),
      shuffle: shuffleRef.current,
      repeat: repeatMode,
    });
    if (nextIndex == null) {
      sessionRef.current.noteEnded();
      setPlaying(false);
      persistSnapshotRef.current(true);
      syncNowPlayingRef.current(true);
      return;
    }
    logPlayback(fromEnded ? 'advance-after-end' : 'advance-next', {
      from,
      to: nextIndex,
      shuffle: shuffleRef.current,
      repeat: repeatMode,
    });
    historyRef.current = pushPlayHistory(historyRef.current, from);
    lastAutoAdvanceAt.current = fromEnded ? Date.now() : 0;
    queuedFromRef.current = null;
    loadRef.current(items, nextIndex, true);
  }, [replayCurrent, setUpNextList]);

  useEffect(() => {
    const audio = new Audio();
    audio.preload = 'metadata';
    audio.setAttribute('playsinline', 'true');
    (audio as HTMLAudioElement & { playsInline?: boolean }).playsInline = true;
    (audio as HTMLAudioElement & { disableRemotePlayback?: boolean }).disableRemotePlayback = true;
    audio.style.display = 'none';
    document.body.appendChild(audio);
    audioRef.current = audio;
    const notePosition = () => {
      const currentTime = audio.currentTime || 0;
      if (shouldRewindStalePosition({
        startAtZero: startAtZeroRef.current,
        hasStarted: sessionRef.current.hasStarted,
        currentTime,
      })) {
        try {
          audio.currentTime = 0;
        } catch (error) {
          // Seek can fail before metadata; a later event retries.
        }
      }
      sessionRef.current.noteSample({
        paused: audio.paused,
        currentTime: audio.currentTime || 0,
        duration: Number.isFinite(audio.duration) ? audio.duration : 0,
        startAtZero: startAtZeroRef.current,
      });
      if (sessionRef.current.hasStarted) startAtZeroRef.current = false;
    };
    const onEnded = () => {
      const currentTime = audio.currentTime || 0;
      const duration = Number.isFinite(audio.duration) ? audio.duration : 0;
      const verdict = decideSongEnd({
        accepted: sessionRef.current.acceptEnded({ currentTime, duration, ended: Boolean(audio.ended) }),
        wantPlaying: sessionRef.current.wantPlaying,
        metadataReady: sessionRef.current.metadataReady,
        ended: Boolean(audio.ended),
        audibleMs: audibleSinceRef.current ? Date.now() - audibleSinceRef.current : 0,
        userSeeked: userSeekedRef.current,
        duration,
        restarts: carriedEndRestartsRef.current,
      });
      logPlayback('ended', {
        verdict,
        id: currentId(),
        time: currentTime,
        duration,
        ended: Boolean(audio.ended),
        audibleMs: audibleSinceRef.current ? Date.now() - audibleSinceRef.current : 0,
        started: sessionRef.current.hasStarted,
        meta: sessionRef.current.metadataReady,
        loading: sessionRef.current.loading,
        want: sessionRef.current.wantPlaying,
      });
      if (verdict === 'restart') {
        // The song "ended" without really playing (Android lost the rewind to
        // 0:00). Start it again instead of skipping it.
        carriedEndRestartsRef.current += 1;
        audibleSinceRef.current = 0;
        startAtZeroRef.current = true;
        sessionRef.current.hasStarted = false;
        try {
          audio.currentTime = 0;
        } catch (error) {
          // The play below still restarts a finished song from the beginning.
        }
        setCurrentTime(0);
        lastPlayCommandAt.current = Date.now();
        dispatchRef.current(sessionRef.current.requestPlay(Date.now()));
        return;
      }
      if (verdict === 'ignore') {
        notePosition();
        return;
      }
      sessionRef.current.noteEnded();
      interruptedRef.current = false;
      playNextFrom(indexRef.current, true);
    };
    const syncPlayback = () => {
      const outcome = sessionRef.current.onTransportEvent({
        paused: audio.paused,
        seeking: Boolean(audio.seeking),
        ended: Boolean(audio.ended),
      });
      notePosition();
      if (outcome.decision === 'playing') {
        interruptedRef.current = false;
        dispatchRef.current(outcome.effects);
        persistSnapshotRef.current(false);
        syncNowPlayingRef.current(true);
        return;
      }
      if (outcome.decision === 'suppress') {
        queueMicrotask(() => {
          if (!sessionRef.current.wantPlaying && !audio.paused) audio.pause();
        });
        return;
      }
      if (outcome.effects.length) dispatchRef.current(outcome.effects);
      if (outcome.decision === 'ignore') return;
      interruptedRef.current = false;
      persistSnapshotRef.current(true);
      syncNowPlayingRef.current(true);
    };
    const noteProgress = () => {
      const time = audio.currentTime || 0;
      if (isPlaybackProgress({
        paused: audio.paused,
        metadataReady: sessionRef.current.metadataReady,
        previousTime: lastProgressTimeRef.current,
        currentTime: time,
      })) markAudible();
      lastProgressTimeRef.current = time;
    };
    const onPlaying = () => {
      if (!audio.paused && sessionRef.current.metadataReady && sessionRef.current.wantPlaying) markAudible();
    };
    const onWaiting = () => {
      // Buffering mid-song: give the connection a while before calling it failed.
      if (!sessionRef.current.wantPlaying) return;
      audiblePlayingRef.current = false;
      armStallWatch();
    };
    const onError = () => {
      // Only errors for the song we are on; a new src clears `audio.error`.
      if (!audio.error || !audio.src || !queueRef.current.length) return;
      const failure = failureFromMediaError(audio.error.code);
      logPlayback('error', { id: currentId(), code: audio.error.code, time: audio.currentTime || 0 });
      if (failure) failRef.current(failure);
    };
    const onTime = () => {
      applyPendingSeek(audio);
      notePosition();
      noteProgress();
      syncTimes(audio);
      persistSnapshotRef.current(false);
      syncNowPlayingRef.current(false);
    };
    const onLoaded = (event?: Event) => {
      if (event && event.type === 'loadedmetadata') {
        logPlayback('metadata', {
          id: currentId(),
          time: audio.currentTime || 0,
          duration: Number.isFinite(audio.duration) ? audio.duration : 0,
          paused: audio.paused,
        });
      }
      sessionRef.current.noteMetadata(Number.isFinite(audio.duration) ? audio.duration : 0);
      applyPendingSeek(audio);
      notePosition();
      syncTimes(audio);
      dispatchRef.current(sessionRef.current.onCanPlay({
        paused: audio.paused,
        seeking: Boolean(audio.seeking),
      }));
      syncNowPlayingRef.current(true);
    };
    audio.addEventListener('ended', onEnded);
    audio.addEventListener('play', syncPlayback);
    audio.addEventListener('playing', syncPlayback);
    audio.addEventListener('pause', syncPlayback);
    audio.addEventListener('timeupdate', onTime);
    audio.addEventListener('loadedmetadata', onLoaded);
    audio.addEventListener('durationchange', onTime);
    const onSeeked = () => {
      dispatchRef.current(sessionRef.current.onSeeked({
        paused: audio.paused,
        seeking: Boolean(audio.seeking),
      }));
    };
    audio.addEventListener('canplay', onLoaded);
    audio.addEventListener('seeked', onSeeked);
    audio.addEventListener('playing', onPlaying);
    audio.addEventListener('waiting', onWaiting);
    audio.addEventListener('stalled', onWaiting);
    audio.addEventListener('error', onError);
    return () => {
      persistSnapshotRef.current(true);
      if (playRetryTimer.current) {
        window.clearTimeout(playRetryTimer.current);
        playRetryTimer.current = 0;
      }
      audio.pause();
      audio.removeEventListener('ended', onEnded);
      audio.removeEventListener('play', syncPlayback);
      audio.removeEventListener('playing', syncPlayback);
      audio.removeEventListener('pause', syncPlayback);
      audio.removeEventListener('timeupdate', onTime);
      audio.removeEventListener('loadedmetadata', onLoaded);
      audio.removeEventListener('durationchange', onTime);
      audio.removeEventListener('canplay', onLoaded);
      audio.removeEventListener('seeked', onSeeked);
      audio.removeEventListener('playing', onPlaying);
      audio.removeEventListener('waiting', onWaiting);
      audio.removeEventListener('stalled', onWaiting);
      audio.removeEventListener('error', onError);
      if (stallTimerRef.current) {
        window.clearTimeout(stallTimerRef.current);
        stallTimerRef.current = 0;
      }
      audio.remove();
      audioRef.current = null;
    };
  }, [applyPendingSeek, armStallWatch, markAudible, playNextFrom, syncTimes]);

  const restoreSnapshot = useCallback((autoplay: boolean) => {
    const key = sessionKeyRef.current;
    const api = clientRef.current;
    if (!key || !api || !audioRef.current) return false;
    const snapshot = readPlaybackSnapshot(window.localStorage, key);
    if (!snapshot) return false;
    logPlayback('restore', { index: snapshot.index, autoplay });
    // Set before loading, which saves the snapshot again straight away.
    queuedFromRef.current = snapshot.queuedFrom == null ? null : snapshot.queuedFrom;
    setUpNextList(snapshot.upNext || []);
    loadRef.current(snapshot.queue, snapshot.index, autoplay, resumePosition(snapshot));
    historyRef.current = snapshot.history || [];
    interruptedRef.current = autoplay ? false : snapshot.interrupted;
    restoredKeyRef.current = key;
    return true;
  }, [setUpNextList]);

  const playTracks = useCallback((tracks: Track[], startIndex = 0) => {
    const playable = tracks.filter((track) => track.id);
    // Compare with the list itself, not a song from Up next appended to it.
    const queuedFrom = queuedFromRef.current;
    const list = listWithoutQueued(queueRef.current, queuedFrom);
    const from = queuedFrom == null ? indexRef.current : queuedFrom;
    if (sameTrackQueue(list, playable) && from !== startIndex) {
      historyRef.current = pushPlayHistory(historyRef.current, from);
    } else if (!sameTrackQueue(list, playable)) {
      historyRef.current = [];
    }
    queuedFromRef.current = null;
    playedRef.current = new Set();
    pendingPlayRef.current = false;
    logPlayback('pick', { index: startIndex });
    load(playable, startIndex, true);
  }, [load]);

  const addToQueue = useCallback((track: Track, playNext = false) => {
    if (!track || !track.id) return;
    // With nothing loaded there is nothing to queue behind: just play it.
    if (!queueRef.current.length) {
      playTracks([track], 0);
      return;
    }
    setUpNextList(addToUpNext(upNextRef.current, track, playNext));
    logPlayback('queue-add', { id: track.id, next: playNext, size: upNextRef.current.length });
    persistSnapshotRef.current(true);
  }, [playTracks, setUpNextList]);

  const removeFromQueue = useCallback((position: number) => {
    setUpNextList(removeFromUpNext(upNextRef.current, position));
    persistSnapshotRef.current(true);
  }, [setUpNextList]);

  const clearQueue = useCallback(() => {
    setUpNextList([]);
    persistSnapshotRef.current(true);
  }, [setUpNextList]);

  const play = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const now = Date.now();
    lastPlayCommandAt.current = now;
    if (!queueRef.current.length) {
      pendingPlayRef.current = true;
      if (!restoreSnapshot(true)) return;
      pendingPlayRef.current = false;
      return;
    }
    pendingPlayRef.current = false;
    interruptedRef.current = false;
    clearPlayRetry();
    const failed = failedRef.current;
    if (failed || audio.error) {
      // A failed element will not play again by itself: load the song afresh
      // and pick up where it stopped.
      const index = failed ? failed.index : indexRef.current;
      const position = failed ? failed.position : resumePointAfterFailure(
        audio.currentTime || 0,
        Number.isFinite(audio.duration) ? audio.duration : 0,
      );
      logPlayback('retry', { index, from: position });
      loadRef.current(queueRef.current, index, true, position);
      return;
    }
    if (!audiblePlayingRef.current) armStallWatch();
    dispatchRef.current(sessionRef.current.requestPlay(now));
    persistSnapshotRef.current(true);
    syncNowPlayingRef.current(true);
  }, [armStallWatch, clearPlayRetry, restoreSnapshot]);

  const pause = useCallback(() => {
    const now = Date.now();
    lastPauseCommandAt.current = now;
    clearPlayRetry();
    clearStallWatch();
    interruptedRef.current = false;
    pendingPlayRef.current = false;
    dispatchRef.current(sessionRef.current.requestPause(now));
    persistSnapshotRef.current(true);
    syncNowPlayingRef.current(true);
  }, [clearPlayRetry, clearStallWatch]);

  failRef.current = (failure: PlaybackFailure) => {
    const audio = audioRef.current;
    const now = Date.now();
    clearStallWatch();
    clearPlayRetry();
    // Pick up where the song stopped; a song that never started keeps its
    // requested start (e.g. a restored position).
    const reached = sessionRef.current.hasStarted && audio ? audio.currentTime || 0 : pendingSeekRef.current;
    const length = audio && Number.isFinite(audio.duration) ? audio.duration : 0;
    failedRef.current = { index: indexRef.current, position: resumePointAfterFailure(reached, length) };
    lastPauseCommandAt.current = now;
    interruptedRef.current = false;
    pendingPlayRef.current = false;
    dispatchRef.current(sessionRef.current.requestPause(now));
    setPlaybackError(failure.message);
    persistSnapshotRef.current(true);
    syncNowPlayingRef.current(true);
  };

  const dismissPlaybackError = useCallback(() => setPlaybackError(null), []);

  const interrupt = useCallback(() => {
    if (shouldIgnoreInterrupt({
      loading: sessionRef.current.loading,
      lastPlayCommandAt: lastPlayCommandAt.current,
      now: Date.now(),
    })) return;
    const now = Date.now();
    lastPauseCommandAt.current = now;
    clearPlayRetry();
    interruptedRef.current = true;
    dispatchRef.current(sessionRef.current.requestPause(now));
    persistSnapshotRef.current(true);
    syncNowPlayingRef.current(true);
  }, [clearPlayRetry]);

  const toggle = useCallback(() => {
    const audio = audioRef.current;
    if (!audio || !queueRef.current.length) return;
    // The button shows Play while a song is loading or has failed; pressing it
    // then must (re)start the song, not pause the pending attempt. A song that
    // is buffering mid-way still shows Pause, and pressing that must pause.
    if (!shownPlayingRef.current && !audiblePlayingRef.current && (sessionRef.current.wantPlaying || failedRef.current || audio.error)) {
      play();
      return;
    }
    const now = Date.now();
    const effects = sessionRef.current.requestToggle(now, {
      paused: audio.paused,
      seeking: Boolean(audio.seeking),
    });
    if (effects.some((effect) => effect.type === 'pause')) {
      lastPauseCommandAt.current = now;
      interruptedRef.current = false;
      pendingPlayRef.current = false;
    } else {
      lastPlayCommandAt.current = now;
      interruptedRef.current = false;
      pendingPlayRef.current = false;
    }
    clearPlayRetry();
    if (!effects.some((effect) => effect.type === 'pause')) armStallWatch();
    dispatchRef.current(effects);
    persistSnapshotRef.current(true);
    syncNowPlayingRef.current(true);
  }, [armStallWatch, clearPlayRetry, play]);

  const next = useCallback(() => {
    const now = Date.now();
    if (isDuplicateTransport({
      action: 'nexttrack',
      lastAction: 'nexttrack',
      lastActionAt: lastLocalNextAt.current,
      now,
    })) {
      logPlayback('next-ignored', { reason: 'double press' });
      return;
    }
    // A press that lands just after a song ended on its own was aimed at that
    // song, which is already gone. Only that one press is dropped, so pressing
    // again (or a deliberate double press) still skips.
    const justAdvanced = shouldIgnoreRemoteSkip({ lastTrackChangeAt: lastAutoAdvanceAt.current, now });
    lastAutoAdvanceAt.current = 0;
    if (justAdvanced) {
      logPlayback('next-ignored', { reason: 'song just ended' });
      return;
    }
    lastLocalNextAt.current = now;
    logPlayback('next', { index: indexRef.current, time: audioRef.current ? audioRef.current.currentTime || 0 : 0 });
    playNextFrom(indexRef.current, false);
  }, [playNextFrom]);

  const prev = useCallback(() => {
    const audio = audioRef.current;
    const items = queueRef.current.filter((track) => track.id);
    // Right after a song change Android can still report the previous song's
    // position; that must not turn Previous into "restart this song".
    const holdingStart = startAtZeroRef.current && !sessionRef.current.hasStarted;
    const action = previousFromHistory({
      currentTime: audio && !holdingStart ? audio.currentTime || 0 : 0,
      currentIndex: indexRef.current,
      history: historyRef.current,
      length: items.length,
    });
    if (action.restart) {
      // A failed song restarted this way starts over when play is pressed.
      if (failedRef.current) failedRef.current = { index: failedRef.current.index, position: 0 };
      if (audio) audio.currentTime = 0;
      setCurrentTime(0);
      persistSnapshotRef.current(true);
      syncNowPlayingRef.current(true);
      return;
    }
    if (!items.length) return;
    const queuedFrom = queuedFromRef.current;
    if (queuedFrom != null && indexRef.current === items.length - 1) {
      // Back from a song out of Up next to the list song it interrupted.
      const history = historyRef.current;
      if (history.length && history[history.length - 1] === queuedFrom) historyRef.current = history.slice(0, -1);
      queuedFromRef.current = null;
      logPlayback('previous', { from: indexRef.current, to: queuedFrom, upNext: true });
      load(listWithoutQueued(items, queuedFrom), queuedFrom, true);
      return;
    }
    historyRef.current = action.history;
    logPlayback('previous', { from: indexRef.current, to: action.index });
    load(items, action.index, true);
  }, [load]);

  const noteUserSeek = useCallback((target: number) => {
    if (sessionRef.current.metadataReady) {
      startAtZeroRef.current = false;
      userSeekedRef.current = true;
      sessionRef.current.hasStarted = true;
      return;
    }
    // The new song has not loaded yet, so Android may still start it at the
    // previous song's position. Apply the seek once it loads, and do not let
    // it vouch for an end that arrives before the song has really played.
    if (!(target > 0)) return;
    startAtZeroRef.current = false;
    pendingSeekRef.current = target;
  }, []);

  const seek = useCallback((seconds: number) => {
    const audio = audioRef.current;
    if (!audio) return;
    const max = Number.isFinite(audio.duration) ? audio.duration : seconds;
    const nextTime = Math.max(0, Math.min(seconds, max || seconds));
    noteUserSeek(nextTime);
    sessionRef.current.noteSeek(Date.now());
    audio.currentTime = nextTime;
    setCurrentTime(nextTime);
    persistSnapshotRef.current(true);
    syncNowPlayingRef.current(true);
  }, [noteUserSeek]);

  const seekBy = useCallback((delta: number) => {
    const audio = audioRef.current;
    if (!audio) return;
    const holdingStart = startAtZeroRef.current && !sessionRef.current.hasStarted;
    const current = holdingStart ? 0 : audio.currentTime || 0;
    const max = Number.isFinite(audio.duration) ? audio.duration : Math.max(0, current + delta);
    const nextTime = Math.max(0, Math.min(current + delta, max || 0));
    noteUserSeek(nextTime);
    sessionRef.current.noteSeek(Date.now());
    audio.currentTime = nextTime;
    setCurrentTime(nextTime);
    persistSnapshotRef.current(true);
    syncNowPlayingRef.current(true);
  }, [noteUserSeek]);

  const toggleShuffle = useCallback(() => {
    setShuffle((current) => {
      const nextValue = !current;
      persist(SHUFFLE_KEY, nextValue ? '1' : '0');
      return nextValue;
    });
  }, []);

  const cycleRepeat = useCallback(() => {
    setRepeat((current) => {
      const nextValue = cycleRepeatMode(current);
      persist(REPEAT_KEY, nextValue);
      return nextValue;
    });
  }, []);

  const stop = useCallback(() => {
    const audio = audioRef.current;
    const now = Date.now();
    clearPlayRetry();
    lastPauseCommandAt.current = now;
    interruptedRef.current = false;
    pendingPlayRef.current = false;
    dispatchRef.current(sessionRef.current.requestPause(now));
    clearStallWatch();
    failedRef.current = null;
    audiblePlayingRef.current = false;
    setPlaybackError(null);
    sessionRef.current.holdSourceChange();
    startAtZeroRef.current = false;
    if (audio) {
      audio.removeAttribute('src');
      audio.removeAttribute('title');
      audio.load();
    }
    sessionRef.current.loading = false;
    setQueue([]);
    setIndex(0);
    setPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    queueRef.current = [];
    indexRef.current = 0;
    playedRef.current = new Set();
    historyRef.current = [];
    queuedFromRef.current = null;
    setPlayingFromUpNext(false);
    setUpNextList([]);
    pendingPlayRef.current = false;
    pendingRemoteRef.current = null;
    clearPlaybackSnapshot(window.localStorage);
    syncNowPlayingRef.current(true);
  }, [clearPlayRetry, clearStallWatch, setUpNextList]);

  useEffect(() => {
    if (!sessionKey) {
      if (restoredKeyRef.current) {
        restoredKeyRef.current = '';
        stop();
      }
      return;
    }
    if (!shouldRestorePlayback({
      sessionKey,
      restoredKey: restoredKeyRef.current,
      queueLength: queueRef.current.length,
    })) {
      if (queueRef.current.length) restoredKeyRef.current = sessionKey;
      return;
    }
    if (!client || !audioRef.current) return;
    restoredKeyRef.current = sessionKey;
    const queued = pendingRemoteRef.current;
    restoreSnapshot(queued ? false : pendingPlayRef.current);
    pendingPlayRef.current = false;
    if (queued && queueRef.current.length) {
      pendingRemoteRef.current = null;
      const action = queued.action || '';
      if (action === 'nexttrack') next();
      else if (action === 'previoustrack') prev();
      else if (action === 'pause' || action === 'interrupt') pause();
      else if (action === 'play') play();
      else if (action === 'stop') stop();
      else if (action === 'seekto' && queued.seekTime != null) seek(queued.seekTime);
    }
  }, [client, next, pause, play, prev, restoreSnapshot, seek, sessionKey, stop]);

  const syncNowPlaying = useCallback((force = false) => {
    const items = queueRef.current;
    const track = items[indexRef.current];
    const audio = audioRef.current;
    const holdingStart = startAtZeroRef.current && !sessionRef.current.hasStarted;
    const info = nowPlayingInfo(track, {
      currentTime: holdingStart ? 0 : (audio ? audio.currentTime || 0 : 0),
      duration: holdingStart ? 0 : (audio && Number.isFinite(audio.duration) ? audio.duration : 0),
      playing: audio ? reportedPlaying(audio.paused, sessionRef.current.wantPlaying) : false,
      interrupted: interruptedRef.current,
    });
    if (!isNativeAndroid()) applyWebMediaSession(getMediaSession(), info);
    const sig = `${info.active ? 1 : 0}|${track ? track.id : 0}|${info.playing ? 1 : 0}|${info.interrupted ? 1 : 0}|${Math.round(info.duration)}`;
    const now = Date.now();
    if (force || sig !== lastNativeSig.current || now - lastNativeAt.current >= 1000) {
      lastNativeSig.current = sig;
      lastNativeAt.current = now;
      updateNativeNowPlaying(info);
    }
  }, []);

  syncNowPlayingRef.current = syncNowPlaying;

  handlersRef.current = {
    play,
    pause,
    interrupt,
    next,
    previous: prev,
    seek,
    seekBy,
    stop,
  };

  useEffect(() => {
    const lastRemote = { action: '', at: 0 };
    const rememberQueueAction = (action: string, seekTime?: number) => {
      pendingRemoteRef.current = { action, seekTime };
      pendingPlayRef.current = action === 'play' || action === 'nexttrack' || action === 'previoustrack';
    };
    const claimRemote = (action: string, now: number) => {
      lastRemote.action = action;
      lastRemote.at = now;
      pullPendingNowPlaying(() => undefined);
    };
    const readyForTransport = (action: string, seekTime?: number) => {
      if (queueRef.current.length || action === 'stop') return true;
      rememberQueueAction(action, seekTime);
      if (!restoreSnapshot(false) || !queueRef.current.length) return false;
      pendingRemoteRef.current = null;
      return true;
    };
    const proxy: NowPlayingHandlers = {
      play: () => {
        const now = Date.now();
        if (isDuplicateTransport({ action: 'play', lastAction: lastRemote.action, lastActionAt: lastRemote.at, now })) return;
        if (!shouldApplyRemoteTransport({
          action: 'play',
          wantPlaying: sessionRef.current.wantPlaying,
          lastPlayCommandAt: lastPlayCommandAt.current,
          lastPauseCommandAt: lastPauseCommandAt.current,
          now,
        })) return;
        claimRemote('play', now);
        if (!queueRef.current.length) rememberQueueAction('play');
        handlersRef.current.play();
        if (queueRef.current.length) pendingRemoteRef.current = null;
      },
      pause: () => {
        const now = Date.now();
        if (isDuplicateTransport({ action: 'pause', lastAction: lastRemote.action, lastActionAt: lastRemote.at, now })) return;
        if (!shouldApplyRemoteTransport({
          action: 'pause',
          wantPlaying: sessionRef.current.wantPlaying,
          lastPlayCommandAt: lastPlayCommandAt.current,
          lastPauseCommandAt: lastPauseCommandAt.current,
          now,
        })) return;
        claimRemote('pause', now);
        if (!readyForTransport('pause')) return;
        handlersRef.current.pause();
      },
      interrupt: () => {
        if (shouldIgnoreInterrupt({
          loading: sessionRef.current.loading,
          lastPlayCommandAt: lastPlayCommandAt.current,
          now: Date.now(),
        })) return;
        if (!readyForTransport('interrupt')) return;
        handlersRef.current.interrupt();
      },
      next: () => {
        const now = Date.now();
        if (isDuplicateTransport({ action: 'nexttrack', lastAction: lastRemote.action, lastActionAt: lastRemote.at, now })) {
          logPlayback('remote-next-ignored', { reason: 'duplicate' });
          return;
        }
        if (shouldIgnoreRemoteSkip({ lastTrackChangeAt: lastTrackChangeAt.current, now })) {
          logPlayback('remote-next-ignored', { reason: 'just changed song' });
          return;
        }
        claimRemote('nexttrack', now);
        if (!readyForTransport('nexttrack')) return;
        handlersRef.current.next();
      },
      previous: () => {
        const now = Date.now();
        if (isDuplicateTransport({ action: 'previoustrack', lastAction: lastRemote.action, lastActionAt: lastRemote.at, now })) return;
        claimRemote('previoustrack', now);
        if (!readyForTransport('previoustrack')) return;
        handlersRef.current.previous();
      },
      seek: (seconds) => {
        if (!readyForTransport('seekto', seconds)) return;
        handlersRef.current.seek(seconds);
      },
      seekBy: (delta) => handlersRef.current.seekBy(delta),
      stop: () => handlersRef.current.stop(),
    };
    // Record where each outside command came from (notification/headset via the
    // native plugin or bridge, the web media session, or a queued action).
    const tagged = (via: string): NowPlayingHandlers => {
      // A command that reached the page live may also have been queued natively
      // as "pending" (when the plugin listener was not registered yet). Drop
      // that copy whether or not the command is acted on, so it cannot replay
      // the next time the app comes to the front.
      const note = (details: Record<string, string | number>) => {
        logPlayback('remote', details);
        if (via === 'plugin' || via === 'bridge') pullPendingNowPlaying(() => undefined);
      };
      return {
        play: () => { note({ action: 'play', via }); proxy.play(); },
        pause: () => { note({ action: 'pause', via }); proxy.pause(); },
        interrupt: () => { note({ action: 'interrupt', via }); proxy.interrupt(); },
        next: () => { note({ action: 'next', via }); proxy.next(); },
        previous: () => { note({ action: 'previous', via }); proxy.previous(); },
        seek: (seconds) => { note({ action: 'seek', via, to: seconds }); proxy.seek(seconds); },
        seekBy: (delta) => { note({ action: 'seekBy', via, by: delta }); proxy.seekBy(delta); },
        stop: () => { note({ action: 'stop', via }); proxy.stop(); },
      };
    };
    const isFirstCopy = createCommandFilter();
    const acceptCommand = (action: string, via: string, id?: number) => {
      if (isFirstCopy(id)) return true;
      logPlayback('remote-copy-ignored', { action, via });
      return false;
    };
    const proxyFromAction = (action: string, seek: number | null, via = 'bridge', id?: number) => {
      if (!acceptCommand(action, via, id)) return;
      const target = tagged(via);
      if (action === 'play') target.play();
      else if (action === 'pause') target.pause();
      else if (action === 'interrupt') target.interrupt();
      else if (action === 'nexttrack') target.next();
      else if (action === 'previoustrack') target.previous();
      else if (action === 'stop') target.stop();
      else if (action === 'seekto' && seek != null) target.seek(seek);
      else if (action === 'seekforward') target.seekBy(10);
      else if (action === 'seekbackward') target.seekBy(-10);
    };
    const bridge = window as Window & {
      __audiochestTransport?: (action: string, seek: number | null, id?: number) => void;
    };
    bridge.__audiochestTransport = (action, seek, id) => proxyFromAction(action, seek, 'bridge', id);
    const unbindWeb = bindWebMediaSession(getMediaSession(), tagged('web'));
    const unbindNative = listenNativeNowPlaying(
      tagged('plugin'),
      (data) => acceptCommand(data.action || '', 'plugin', data.id),
    );
    let unbindApp: (() => void) | undefined;
    try {
      const app = (Plugins as { App?: { addListener?: (event: string, cb: (state: { isActive: boolean }) => void) => { remove: () => void } } }).App;
      if (app && typeof app.addListener === 'function') {
        const handle = app.addListener('appStateChange', (state) => {
          logPlayback('app', { active: state.isActive });
          persistSnapshotRef.current(true);
          if (state.isActive) pullPendingNowPlaying((data) => proxyFromAction(data.action || '', data.seekTime == null ? null : data.seekTime, 'pending', data.id));
          else syncNowPlayingRef.current(true);
        });
        unbindApp = () => {
          try {
            if (handle && typeof handle.remove === 'function') handle.remove();
          } catch (error) {
            // Ignore app-state listener cleanup failures.
          }
        };
      }
    } catch (error) {
      // App plugin is optional on web.
    }
    return () => {
      delete bridge.__audiochestTransport;
      unbindWeb();
      unbindNative();
      if (unbindApp) unbindApp();
    };
  }, []);

  const current = queue[index];
  const value = useMemo(() => ({
    queue,
    index,
    playing,
    current,
    title: current ? displayTitle(current) : '',
    currentTime,
    duration,
    shuffle,
    repeat,
    playTracks,
    upNext,
    playingFromUpNext,
    addToQueue,
    removeFromQueue,
    clearQueue,
    toggle,
    next,
    prev,
    seek,
    toggleShuffle,
    cycleRepeat,
    stop,
    playbackError,
    dismissPlaybackError,
  }), [queue, index, playing, current, currentTime, duration, shuffle, repeat, playTracks, upNext, playingFromUpNext, addToQueue, removeFromQueue, clearQueue, toggle, next, prev, seek, toggleShuffle, cycleRepeat, stop, playbackError, dismissPlaybackError]);

  return <PlayerContext.Provider value={value}>{children}</PlayerContext.Provider>;
};

export function usePlayer(): PlayerContextValue {
  const value = useContext(PlayerContext);
  if (!value) throw new Error('usePlayer must be used within PlayerProvider');
  return value;
}
