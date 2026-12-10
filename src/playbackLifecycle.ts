export type PauseDecision = 'playing' | 'ignore' | 'paused' | 'suppress';

export const TRANSPORT_ECHO_MS = 600;
export const SKIP_ECHO_MS = 1000;
export const INTERRUPT_GRACE_MS = 800;
export const PAUSE_TOGGLE_SETTLE_MS = 400;
export const PLAY_RETRY_LIMIT = 6;
export const SEEK_PLAY_RETRY_LIMIT = 12;

export function decidePauseEvent(input: {
  paused: boolean;
  wantPlaying: boolean;
  loading: boolean;
}): PauseDecision {
  if (!input.paused) {
    if (!input.wantPlaying) return 'suppress';
    return 'playing';
  }
  if (input.loading || input.wantPlaying) return 'ignore';
  return 'paused';
}

export function nextToggleAction(
  wantPlaying: boolean,
  paused: boolean,
  timing?: { now: number; lastPauseAt: number; lastSeekAt?: number; settleMs?: number },
): 'play' | 'pause' {
  if (wantPlaying) return 'pause';
  if (!paused) {
    if (!timing) return 'pause';
    const settle = timing.settleMs == null ? PAUSE_TOGGLE_SETTLE_MS : timing.settleMs;
    const soughtAfterPause = (timing.lastSeekAt || 0) > timing.lastPauseAt;
    if (!soughtAfterPause && timing.lastPauseAt > 0 && timing.now - timing.lastPauseAt < settle) return 'pause';
    return 'play';
  }
  return 'play';
}

export function isDuplicateTransport(input: {
  action: string;
  lastAction: string;
  lastActionAt: number;
  now: number;
  windowMs?: number;
}): boolean {
  if (!input.action || input.action !== input.lastAction) return false;
  const windowMs = input.windowMs == null ? 300 : input.windowMs;
  return input.now - input.lastActionAt < windowMs;
}

export function shouldApplyRemoteTransport(input: {
  action: 'play' | 'pause';
  wantPlaying: boolean;
  lastPlayCommandAt: number;
  lastPauseCommandAt: number;
  now: number;
  echoWindowMs?: number;
}): boolean {
  const windowMs = input.echoWindowMs == null ? TRANSPORT_ECHO_MS : input.echoWindowMs;
  if (input.action === 'play') {
    if (input.wantPlaying) return false;
    if (input.now - input.lastPauseCommandAt < windowMs) return false;
    return true;
  }
  if (!input.wantPlaying) return false;
  if (input.now - input.lastPlayCommandAt < windowMs) return false;
  return true;
}

export function shouldIgnoreInterrupt(input: {
  loading: boolean;
  lastPlayCommandAt: number;
  now: number;
  graceMs?: number;
}): boolean {
  if (input.loading) return true;
  const grace = input.graceMs == null ? INTERRUPT_GRACE_MS : input.graceMs;
  return input.now - input.lastPlayCommandAt < grace;
}

export function classifyPlayFailure(input: {
  generationMatch: boolean;
  wantPlaying: boolean;
  errorName?: string;
}): 'ignore' | 'retry' | 'stop' {
  if (!input.generationMatch || !input.wantPlaying) return 'ignore';
  if (!input.errorName || input.errorName === 'AbortError') return 'retry';
  return 'stop';
}

export function nextPlaybackStep(input: {
  wantPlaying: boolean;
  paused: boolean;
  seeking: boolean;
  allowDuringSeek?: boolean;
}): 'play' | 'wait' | 'idle' {
  if (!input.wantPlaying || !input.paused) return 'idle';
  if (input.seeking && !input.allowDuringSeek) return 'wait';
  return 'play';
}

export function canRetryAbortedPlay(retries: number, limit = 3): boolean {
  return retries < limit;
}

export function decidePlaySettlement(input: {
  generationMatch: boolean;
  wantPlaying: boolean;
  paused: boolean;
  seeking: boolean;
  loading: boolean;
  errorName?: string;
  retries: number;
  unlocked: boolean;
  limit?: number;
  seekingLimit?: number;
}): 'ignore' | 'retry' | 'stop' {
  if (!input.generationMatch || !input.wantPlaying) return 'ignore';
  if (!input.paused) return 'ignore';
  const retryableDenial = input.errorName === 'NotAllowedError' && input.unlocked;
  if (input.errorName && input.errorName !== 'AbortError' && !retryableDenial) return 'stop';
  if (input.loading) return 'ignore';
  const limit = input.seeking
    ? (input.seekingLimit == null ? SEEK_PLAY_RETRY_LIMIT : input.seekingLimit)
    : (input.limit == null ? PLAY_RETRY_LIMIT : input.limit);
  if (input.retries >= limit) return 'ignore';
  return 'retry';
}

export function playRetryDelay(attempt: number, seeking: boolean): number {
  if (attempt <= 1) return 0;
  return seeking ? 200 : 80;
}

export function shouldIssuePlay(input: {
  wantPlaying: boolean;
  paused: boolean;
  seeking: boolean;
  allowDuringSeek: boolean;
  kickIfRunning: boolean;
}): 'play' | 'kick' | 'skip' {
  if (!input.wantPlaying) return 'skip';
  if (!input.paused) return input.kickIfRunning ? 'kick' : 'skip';
  if (input.seeking && !input.allowDuringSeek) return 'skip';
  return 'play';
}

export function shouldResumeAfterIgnoredPause(input: {
  decision: PauseDecision;
  paused: boolean;
  ended?: boolean;
  wantPlaying: boolean;
  loading: boolean;
  seeking: boolean;
  retries: number;
  retryLimit?: number;
  seekingRetryLimit?: number;
}): boolean {
  if (input.decision !== 'ignore' || !input.paused || !input.wantPlaying || input.loading) return false;
  // A finished song pauses itself just before `ended` fires. Calling play()
  // here would rewind and restart it, so `ended` would never advance the queue.
  if (input.ended) return false;
  const limit = input.seeking
    ? (input.seekingRetryLimit == null ? SEEK_PLAY_RETRY_LIMIT : input.seekingRetryLimit)
    : (input.retryLimit == null ? PLAY_RETRY_LIMIT : input.retryLimit);
  return input.retries < limit;
}

export function decideEndedEvent(input: {
  wantPlaying: boolean;
  duration: number;
  currentTime?: number;
  loading?: boolean;
  hasStarted?: boolean;
  ended?: boolean;
}): 'advance' | 'ignore' {
  if (input.loading) return 'ignore';
  if (input.hasStarted === false) return 'ignore';
  // The element says the song that started really finished. Trust it even when
  // the file ended short of its reported length (common with VBR MP3s).
  if (input.ended) return 'advance';
  if (!(input.duration > 0)) return 'ignore';
  if (input.currentTime != null && input.currentTime < input.duration - 1) return 'ignore';
  return 'advance';
}

export const CARRIED_END_RESTART_LIMIT = 2;
export const MIN_AUDIBLE_MS = 2000;

/**
 * What to do when the element says the current song ended.
 *
 * Android can start a new song at the previous song's position, and a rewind
 * to 0:00 sent right then can be lost while the element still reports 0:00.
 * When the new song is shorter than that position it "ends" almost at once,
 * after looking like it started. Only a song that has been audible for a
 * couple of seconds (or that the listener seeked in) may move the queue on;
 * one that ends without really playing is restarted from 0:00. If restarting
 * keeps failing, move on so a broken file cannot stop playback for good.
 */
export function decideSongEnd(input: {
  /** acceptEnded's verdict from position, length and load state. */
  accepted: 'advance' | 'ignore';
  wantPlaying: boolean;
  metadataReady: boolean;
  ended: boolean;
  /** How long the current song has been audible, in ms (0 if never). */
  audibleMs: number;
  userSeeked: boolean;
  duration: number;
  restarts: number;
  minAudibleMs?: number;
  restartLimit?: number;
}): 'advance' | 'restart' | 'ignore' {
  const minMs = input.minAudibleMs == null ? MIN_AUDIBLE_MS : input.minAudibleMs;
  const needed = input.duration > 0 ? Math.min(minMs, input.duration * 500) : minMs;
  const reallyPlayed = input.userSeeked || input.audibleMs >= needed;
  if (input.accepted === 'advance' && reallyPlayed) return 'advance';
  if (reallyPlayed || !input.wantPlaying || !input.metadataReady || !input.ended) return 'ignore';
  const limit = input.restartLimit == null ? CARRIED_END_RESTART_LIMIT : input.restartLimit;
  return input.restarts < limit ? 'restart' : 'advance';
}

export function shouldRewindStalePosition(input: {
  startAtZero: boolean;
  hasStarted: boolean;
  currentTime: number;
}): boolean {
  return input.startAtZero && !input.hasStarted && input.currentTime > 1;
}

export function shouldIgnoreRemoteSkip(input: {
  lastTrackChangeAt: number;
  now: number;
  windowMs?: number;
}): boolean {
  if (!(input.lastTrackChangeAt > 0)) return false;
  const windowMs = input.windowMs == null ? SKIP_ECHO_MS : input.windowMs;
  return input.now - input.lastTrackChangeAt < windowMs;
}

export function shouldRestorePlayback(input: {
  sessionKey: string;
  restoredKey: string;
  queueLength: number;
}): boolean {
  if (!input.sessionKey) return false;
  if (input.restoredKey === input.sessionKey) return false;
  if (input.queueLength > 0) return false;
  return true;
}

export function shouldIgnorePlayRejection(currentGen: number, requestGen: number): boolean {
  return currentGen !== requestGen;
}

export function applyPendingSeek(
  currentTime: number,
  pendingSeek: number,
  duration: number,
): { time: number; pending: number } {
  if (!(pendingSeek > 0)) return { time: currentTime, pending: 0 };
  if (!(duration > 0)) return { time: currentTime, pending: pendingSeek };
  return { time: Math.max(0, Math.min(pendingSeek, duration)), pending: 0 };
}
