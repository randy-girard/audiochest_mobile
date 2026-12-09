import {
  failureFromMediaError,
  isPlaybackProgress,
  resumePointAfterFailure,
  stalledFailure,
} from './playbackFailure';

describe('failureFromMediaError', () => {
  it('ignores aborted loads, which happen whenever the song changes', () => {
    expect(failureFromMediaError(1)).toBeNull();
    expect(failureFromMediaError(undefined)).toBeNull();
    expect(failureFromMediaError(null)).toBeNull();
  });

  it('reports network and unreachable-source errors as connection trouble', () => {
    expect(failureFromMediaError(2)).toEqual(expect.objectContaining({ kind: 'network' }));
    expect(failureFromMediaError(4)).toEqual(expect.objectContaining({ kind: 'network' }));
    expect(failureFromMediaError(2)!.message).toMatch(/connection/i);
  });

  it('reports a file that cannot be decoded separately', () => {
    expect(failureFromMediaError(3)).toEqual(expect.objectContaining({ kind: 'decode' }));
  });

  it('explains a load that never started', () => {
    expect(stalledFailure().message).toMatch(/too long/i);
  });
});

describe('isPlaybackProgress', () => {
  const base = { paused: false, metadataReady: true, previousTime: 10, currentTime: 10.25 };

  it('counts forward movement of a loaded, running song', () => {
    expect(isPlaybackProgress(base)).toBe(true);
  });

  it('does not count a paused song, one still loading, or a stale jump', () => {
    expect(isPlaybackProgress({ ...base, paused: true })).toBe(false);
    expect(isPlaybackProgress({ ...base, metadataReady: false })).toBe(false);
    expect(isPlaybackProgress({ ...base, currentTime: 10 })).toBe(false);
    expect(isPlaybackProgress({ ...base, previousTime: 0, currentTime: 176 })).toBe(false);
  });
});

describe('resumePointAfterFailure', () => {
  it('picks up where the song stopped', () => {
    expect(resumePointAfterFailure(95, 200)).toBe(95);
  });

  it('starts over when it barely started or was at the very end', () => {
    expect(resumePointAfterFailure(0.4, 200)).toBe(0);
    expect(resumePointAfterFailure(199.5, 200)).toBe(0);
  });
});
