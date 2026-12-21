import { LONG_PRESS_MS, createLongPress } from './longPress';

function fakeTimers() {
  let nextId = 0;
  const pending = new Map<number, { run: () => void; at: number }>();
  let now = 0;
  return {
    timers: {
      set: (run: () => void, ms: number) => {
        nextId += 1;
        pending.set(nextId, { run, at: now + ms });
        return nextId;
      },
      clear: (id: number) => { pending.delete(id); },
    },
    advance(ms: number) {
      now += ms;
      Array.from(pending.entries()).forEach(([id, item]) => {
        if (item.at <= now) {
          pending.delete(id);
          item.run();
        }
      });
    },
  };
}

describe('createLongPress', () => {
  it('fires after the finger is held still, and swallows the click that follows', () => {
    const clock = fakeTimers();
    const held: string[] = [];
    const press = createLongPress<string>((item) => held.push(item), clock.timers);
    press.down('song', 10, 10);
    press.move(14, 12);
    clock.advance(LONG_PRESS_MS);
    expect(held).toEqual(['song']);
    press.up();
    expect(press.consumeClick()).toBe(true);
    expect(press.consumeClick()).toBe(false);
  });

  it('does not fire for a tap, so the tap still plays the song', () => {
    const clock = fakeTimers();
    const held: string[] = [];
    const press = createLongPress<string>((item) => held.push(item), clock.timers);
    press.down('song', 10, 10);
    clock.advance(LONG_PRESS_MS - 100);
    press.up();
    clock.advance(1000);
    expect(held).toEqual([]);
    expect(press.consumeClick()).toBe(false);
  });

  it('does not fire when the finger moves to scroll or swipe', () => {
    const clock = fakeTimers();
    const held: string[] = [];
    const press = createLongPress<string>((item) => held.push(item), clock.timers);
    press.down('song', 10, 10);
    press.move(10, 40);
    clock.advance(1000);
    expect(held).toEqual([]);
  });
});
