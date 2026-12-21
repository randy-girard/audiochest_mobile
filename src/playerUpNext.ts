import { Track } from './types';

/**
 * "Up next" holds songs the listener queued by hand. They play before the
 * player goes back to the list it was playing, which then carries on with the
 * shuffle and repeat settings as before.
 *
 * While a queued song plays it is appended to the end of the list, so the
 * list's own indices (history, shuffle pool, resume point) never shift.
 * `queuedFrom` is the list position to carry on from once the queued songs are
 * done; it is null when the current song is one of the list's own.
 */

export function addToUpNext(upNext: Track[], track: Track, playNext = false): Track[] {
  if (!track || !track.id) return upNext;
  return playNext ? [track].concat(upNext) : upNext.concat(track);
}

export function removeFromUpNext(upNext: Track[], position: number): Track[] {
  if (!Number.isInteger(position) || position < 0 || position >= upNext.length) return upNext;
  return upNext.slice(0, position).concat(upNext.slice(position + 1));
}

/** The list the listener was playing, without a queued song appended to it. */
export function listWithoutQueued(list: Track[], queuedFrom: number | null): Track[] {
  return queuedFrom == null ? list : list.slice(0, -1);
}

/** Moves on to the first queued song, or returns null when nothing is queued. */
export function startQueuedTrack(input: {
  list: Track[];
  index: number;
  queuedFrom: number | null;
  upNext: Track[];
}): { list: Track[]; index: number; queuedFrom: number; upNext: Track[] } | null {
  const [track, ...rest] = input.upNext;
  if (!track) return null;
  const base = listWithoutQueued(input.list, input.queuedFrom);
  if (!base.length) return null;
  return {
    list: base.concat(track),
    index: base.length,
    queuedFrom: input.queuedFrom == null ? input.index : input.queuedFrom,
    upNext: rest,
  };
}

/**
 * The songs a playlist made from the queue should hold: the song playing now
 * when it came from Up next, then the songs still queued. A song queued twice
 * is kept once, where it first appears.
 */
export function queueTrackIds(input: { current?: Track; playingFromUpNext: boolean; upNext: Track[] }): number[] {
  const tracks = input.playingFromUpNext && input.current ? [input.current].concat(input.upNext) : input.upNext;
  const ids: number[] = [];
  tracks.forEach((track) => {
    if (track && track.id && !ids.includes(track.id)) ids.push(track.id);
  });
  return ids;
}

/** Whether a saved `queuedFrom` still fits the saved list and position. */
export function validQueuedFrom(queuedFrom: unknown, queueLength: number, index: number): number | null {
  if (typeof queuedFrom !== 'number' || !Number.isInteger(queuedFrom)) return null;
  if (queueLength < 2 || index !== queueLength - 1) return null;
  if (queuedFrom < 0 || queuedFrom >= queueLength - 1) return null;
  return queuedFrom;
}
