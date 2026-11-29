import { describe, it, expect } from 'vitest';
import { createReadingTracker, parseReadingMessage, READING_MAX_MESSAGES_PER_SEC } from '../src/main/prompter/reading';
import type { PrompterReadingState } from '../src/shared/types';

const SCRIPT = 'Good evening and welcome.\n\nTonight we celebrate.';

describe('parseReadingMessage', () => {
  it('accepts a report that matches the current script', () => {
    expect(parseReadingMessage({ type: 'prompter_reading', charIndex: 27, scriptLength: SCRIPT.length }, SCRIPT)).toBe(27);
  });

  it('accepts charIndex 0 and charIndex at the end of the script', () => {
    expect(parseReadingMessage({ type: 'prompter_reading', charIndex: 0, scriptLength: SCRIPT.length }, SCRIPT)).toBe(0);
    expect(
      parseReadingMessage({ type: 'prompter_reading', charIndex: SCRIPT.length, scriptLength: SCRIPT.length }, SCRIPT)
    ).toBe(SCRIPT.length);
  });

  it('rejects a report laid out from a different script (stale after a load)', () => {
    expect(parseReadingMessage({ type: 'prompter_reading', charIndex: 3, scriptLength: 999 }, SCRIPT)).toBeNull();
  });

  it.each([
    ['wrong type', { type: 'subscribe', charIndex: 1, scriptLength: SCRIPT.length }],
    ['negative', { type: 'prompter_reading', charIndex: -1, scriptLength: SCRIPT.length }],
    ['past the end', { type: 'prompter_reading', charIndex: SCRIPT.length + 1, scriptLength: SCRIPT.length }],
    ['fractional', { type: 'prompter_reading', charIndex: 2.5, scriptLength: SCRIPT.length }],
    ['string', { type: 'prompter_reading', charIndex: '4', scriptLength: SCRIPT.length }],
    ['missing length', { type: 'prompter_reading', charIndex: 4 }],
    ['null', null],
    ['array', [1, 2]],
  ])('rejects %s', (_label, msg) => {
    expect(parseReadingMessage(msg, SCRIPT)).toBeNull();
  });
});

describe('createReadingTracker', () => {
  function setup() {
    const published: PrompterReadingState[] = [];
    const tracker = createReadingTracker((s) => published.push(s));
    return { tracker, published, last: () => published[published.length - 1] };
  }

  it('starts empty and publishes the reporter count when a display connects', () => {
    const { tracker, last } = setup();
    expect(tracker.current()).toEqual({ charIndex: null, source: null, reporters: 0, updatedAt: null });
    tracker.add(Symbol('a'), { primary: false }, 1000);
    expect(last()).toMatchObject({ charIndex: null, source: null, reporters: 1 });
  });

  it('publishes a display report', () => {
    const { tracker, last } = setup();
    const a = Symbol('a');
    tracker.add(a, { primary: false }, 1000);
    tracker.report(a, 40, 1100);
    expect(last()).toEqual({ charIndex: 40, source: 'display', reporters: 1, updatedAt: 1100 });
  });

  it('does not republish when nothing changed', () => {
    const { tracker, published } = setup();
    const a = Symbol('a');
    tracker.add(a, { primary: false }, 1000);
    tracker.report(a, 40, 1100);
    const before = published.length;
    tracker.report(a, 40, 1200);
    expect(published.length).toBe(before);
  });

  it('prefers the primary display over an earlier ordinary display', () => {
    const { tracker, last } = setup();
    const tablet = Symbol('tablet');
    const glass = Symbol('glass');
    tracker.add(tablet, { primary: false }, 1000);
    tracker.report(tablet, 10, 1010);
    tracker.add(glass, { primary: true }, 2000);
    tracker.report(glass, 55, 2010);
    expect(last()).toMatchObject({ charIndex: 55, source: 'primary', reporters: 2 });
    // The tablet keeps reporting a different line; the primary still wins.
    tracker.report(tablet, 12, 2020);
    expect(last()).toMatchObject({ charIndex: 55, source: 'primary' });
  });

  it('among ordinary displays, follows the one that connected first', () => {
    const { tracker, last } = setup();
    const first = Symbol('first');
    const second = Symbol('second');
    tracker.add(first, { primary: false }, 1000);
    tracker.add(second, { primary: false }, 2000);
    tracker.report(second, 99, 2100);
    // Only the second has reported so far, so it is used...
    expect(last()).toMatchObject({ charIndex: 99, source: 'display' });
    // ...until the first one reports.
    tracker.report(first, 20, 2200);
    expect(last()).toMatchObject({ charIndex: 20, source: 'display' });
  });

  it('falls back to the next display when the chosen one disconnects', () => {
    const { tracker, last } = setup();
    const glass = Symbol('glass');
    const tablet = Symbol('tablet');
    tracker.add(glass, { primary: true }, 1000);
    tracker.add(tablet, { primary: false }, 1500);
    tracker.report(glass, 70, 1600);
    tracker.report(tablet, 68, 1600);
    tracker.remove(glass, 1700);
    expect(last()).toEqual({ charIndex: 68, source: 'display', reporters: 1, updatedAt: 1700 });
    tracker.remove(tablet, 1800);
    expect(last()).toEqual({ charIndex: null, source: null, reporters: 0, updatedAt: 1800 });
  });

  it('clearReports forgets every position (new script) but keeps the displays', () => {
    const { tracker, last } = setup();
    const a = Symbol('a');
    tracker.add(a, { primary: false }, 1000);
    tracker.report(a, 40, 1100);
    tracker.clearReports(1200);
    expect(last()).toEqual({ charIndex: null, source: null, reporters: 1, updatedAt: 1200 });
    tracker.report(a, 0, 1300);
    expect(last()).toMatchObject({ charIndex: 0, source: 'display' });
  });

  it('ignores reports from a socket it never added', () => {
    const { tracker, published } = setup();
    tracker.report(Symbol('ghost'), 5, 1000);
    expect(published).toHaveLength(0);
  });

  it('rate-limits a chatty socket', () => {
    const { tracker } = setup();
    const a = Symbol('a');
    tracker.add(a, { primary: false }, 1000);
    let accepted = 0;
    for (let i = 0; i < READING_MAX_MESSAGES_PER_SEC * 3; i++) {
      if (tracker.allow(a, 1000 + i)) accepted++;
    }
    expect(accepted).toBe(READING_MAX_MESSAGES_PER_SEC);
    // A new one-second window admits messages again.
    expect(tracker.allow(a, 2500)).toBe(true);
  });
});
