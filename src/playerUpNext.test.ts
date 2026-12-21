import {
  addToUpNext,
  listWithoutQueued,
  queueTrackIds,
  removeFromUpNext,
  startQueuedTrack,
  validQueuedFrom,
} from './playerUpNext';
import { Track } from './types';

function track(id: number): Track {
  return { id, title: `Track ${id}` };
}

const ids = (list: Track[]) => list.map((item) => item.id);

describe('addToUpNext', () => {
  it('adds to the end, or to the front for play next', () => {
    expect(ids(addToUpNext([track(1)], track(2)))).toEqual([1, 2]);
    expect(ids(addToUpNext([track(1)], track(2), true))).toEqual([2, 1]);
  });

  it('allows the same song twice and ignores a song with no id', () => {
    expect(ids(addToUpNext([track(1)], track(1)))).toEqual([1, 1]);
    expect(ids(addToUpNext([track(1)], { id: 0, title: '' }))).toEqual([1]);
  });
});

describe('removeFromUpNext', () => {
  it('removes only the song at that position', () => {
    expect(ids(removeFromUpNext([track(1), track(2), track(1)], 2))).toEqual([1, 2]);
  });

  it('ignores a position that is not in the list', () => {
    const list = [track(1)];
    expect(removeFromUpNext(list, 3)).toBe(list);
    expect(removeFromUpNext(list, -1)).toBe(list);
  });
});

describe('startQueuedTrack', () => {
  const list = [track(1), track(2), track(3)];

  it('appends the first queued song and remembers where the list was', () => {
    const result = startQueuedTrack({ list, index: 1, queuedFrom: null, upNext: [track(9), track(8)] });
    expect(result && ids(result.list)).toEqual([1, 2, 3, 9]);
    expect(result && result.index).toBe(3);
    expect(result && result.queuedFrom).toBe(1);
    expect(result && ids(result.upNext)).toEqual([8]);
  });

  it('replaces the queued song that just played and keeps the original place', () => {
    const result = startQueuedTrack({ list: list.concat(track(9)), index: 3, queuedFrom: 1, upNext: [track(8)] });
    expect(result && ids(result.list)).toEqual([1, 2, 3, 8]);
    expect(result && result.index).toBe(3);
    expect(result && result.queuedFrom).toBe(1);
  });

  it('returns null when nothing is queued', () => {
    expect(startQueuedTrack({ list, index: 0, queuedFrom: null, upNext: [] })).toBeNull();
  });
});

describe('listWithoutQueued', () => {
  it('drops the appended queued song only while one is playing', () => {
    expect(ids(listWithoutQueued([track(1), track(9)], 0))).toEqual([1]);
    expect(ids(listWithoutQueued([track(1), track(9)], null))).toEqual([1, 9]);
  });
});

describe('validQueuedFrom', () => {
  it('accepts a place in the list while the appended song is current', () => {
    expect(validQueuedFrom(1, 4, 3)).toBe(1);
  });

  it('rejects values that do not fit the saved list', () => {
    expect(validQueuedFrom(undefined, 4, 3)).toBeNull();
    expect(validQueuedFrom(3, 4, 3)).toBeNull();
    expect(validQueuedFrom(1, 4, 2)).toBeNull();
    expect(validQueuedFrom(0, 1, 0)).toBeNull();
    expect(validQueuedFrom(1.5, 4, 3)).toBeNull();
  });
});

describe('queueTrackIds', () => {
  it('keeps the playing song when it came from the queue, then the queued songs once each', () => {
    expect(queueTrackIds({ current: track(5), playingFromUpNext: true, upNext: [track(6), track(5), track(7)] }))
      .toEqual([5, 6, 7]);
  });

  it('leaves out a playing song that came from the list', () => {
    expect(queueTrackIds({ current: track(5), playingFromUpNext: false, upNext: [track(6)] })).toEqual([6]);
  });
});
