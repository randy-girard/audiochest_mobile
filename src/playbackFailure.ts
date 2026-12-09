/** How long a requested song may sit without making progress before we give up. */
export const STALL_TIMEOUT_MS = 20_000;

// MediaError codes (https://html.spec.whatwg.org/multipage/media.html#mediaerror).
const MEDIA_ERR_ABORTED = 1;
const MEDIA_ERR_DECODE = 3;

export type PlaybackFailureKind = 'network' | 'decode' | 'stalled';

export interface PlaybackFailure {
  kind: PlaybackFailureKind;
  message: string;
}

/**
 * Classifies an <audio> error. Aborted loads are ours (changing songs), not
 * failures. A server that is unreachable or refuses the request shows up as
 * a network or "source not supported" error, so both read as connection trouble.
 */
export function failureFromMediaError(code: number | undefined | null): PlaybackFailure | null {
  if (!code || code === MEDIA_ERR_ABORTED) return null;
  if (code === MEDIA_ERR_DECODE) {
    return { kind: 'decode', message: 'This song could not be played. Press play to try again.' };
  }
  return {
    kind: 'network',
    message: 'Could not load this song. Check your connection, then press play to try again.',
  };
}

export function stalledFailure(): PlaybackFailure {
  return {
    kind: 'stalled',
    message: 'This song is taking too long to load. Check your connection, then press play to try again.',
  };
}

/**
 * True when the element is really producing sound for the current song: it is
 * running, the song's own metadata has loaded, and the position moved forward.
 * Android's stale position from the previous song never counts.
 */
export function isPlaybackProgress(input: {
  paused: boolean;
  metadataReady: boolean;
  previousTime: number;
  currentTime: number;
}): boolean {
  if (input.paused || !input.metadataReady) return false;
  return input.currentTime > input.previousTime && input.currentTime - input.previousTime < 5;
}

/** Where to pick up again after a failure: where it stopped, unless that was the very start. */
export function resumePointAfterFailure(position: number, duration: number): number {
  if (!(position > 1)) return 0;
  if (duration > 0 && position >= duration - 1) return 0;
  return position;
}
