import { describe, expect, it } from 'vitest';
import { PendingRestoreCancels } from './readingPlaceRestore';

describe('pending reading place restores', () => {
  it('keeps a same-scroller successor when an older completion arrives late', () => {
    const pending = new PendingRestoreCancels<object>();
    const scroller = {};
    let olderCancelCalls = 0;
    const older = () => {
      olderCancelCalls++;
      pending.finish(scroller, older);
    };
    const successor = () => {
      pending.finish(scroller, successor);
    };

    pending.replace(scroller, older);
    pending.replace(scroller, successor);
    expect(olderCancelCalls).toBe(1);
    expect(pending.isCurrent(scroller, successor)).toBe(true);

    older();

    expect(pending.finish(scroller, older)).toBe(false);
    expect(pending.isCurrent(scroller, successor)).toBe(true);
  });
});
