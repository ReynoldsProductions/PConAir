import { describe, it, expect } from 'vitest';
import {
  DEFAULT_TILE_LAYOUT,
  layoutTiles,
  normalizeTileLayout,
  tileVariableDefinitions,
  tileVariableValues,
} from '../packages/companion-module-pconair/src/prompter-tiles';
import { VARIABLE_DEFINITIONS, stateToVariables } from '../packages/companion-module-pconair/src/variables';
import { buildPresets } from '../packages/companion-module-pconair/src/presets';
import type { PcoState } from '../packages/companion-module-pconair/src/client';

const SCRIPT = 'Good evening and welcome.\n\nTonight we celebrate the extraordinary people who made this season.';

describe('layoutTiles', () => {
  it('starts at the reading position and packs whole words into each key', () => {
    const at = SCRIPT.indexOf('Tonight');
    const rows = layoutTiles(SCRIPT, at, { rows: 2, cols: 4, maxChars: 7 });
    expect(rows).toEqual([
      ['Tonight', 'we', 'celebr-', 'ate the'],
      ['extrao-', 'rdinary', 'people', 'who'],
    ]);
  });

  it('combines short words into one key when they fit', () => {
    const rows = layoutTiles('of the end of it', 0, { rows: 1, cols: 3, maxChars: 7 });
    expect(rows).toEqual([['of the', 'end of', 'it']]);
  });

  it('always returns rows × cols, padding with blanks when the script runs out', () => {
    const rows = layoutTiles('The end.', 0, { rows: 2, cols: 3, maxChars: 7 });
    expect(rows).toEqual([
      ['The', 'end.', ''],
      ['', '', ''],
    ]);
  });

  it('backs up to the start of a word if the position lands mid-word', () => {
    const rows = layoutTiles(SCRIPT, SCRIPT.indexOf('ening'), { rows: 1, cols: 2, maxChars: 8 });
    expect(rows[0][0]).toBe('evening');
  });

  it('is all blanks when nothing is reporting a position', () => {
    expect(layoutTiles(SCRIPT, null, { rows: 1, cols: 2, maxChars: 7 })).toEqual([['', '']]);
  });

  it('is all blanks with no script', () => {
    expect(layoutTiles('', 0, { rows: 1, cols: 2, maxChars: 7 })).toEqual([['', '']]);
  });

  it('treats paragraph breaks and newlines as word breaks', () => {
    const rows = layoutTiles('one\n\ntwo\nthree', 0, { rows: 1, cols: 3, maxChars: 5 });
    expect(rows).toEqual([['one', 'two', 'three']]);
  });

  it('clamps a position past the end of the script', () => {
    expect(layoutTiles('abc', 99, { rows: 1, cols: 1, maxChars: 5 })).toEqual([['']]);
  });
});

describe('normalizeTileLayout', () => {
  it('defaults to two rows of 16 keys, the Stream Deck Studio', () => {
    expect(normalizeTileLayout({})).toEqual(DEFAULT_TILE_LAYOUT);
    expect(DEFAULT_TILE_LAYOUT).toEqual({ rows: 2, cols: 16, maxChars: 7 });
  });

  it('clamps and rounds out-of-range values', () => {
    expect(normalizeTileLayout({ rows: 0, cols: 99, maxChars: 2.6 })).toEqual({ rows: 1, cols: 16, maxChars: 3 });
    expect(normalizeTileLayout({ rows: 9, cols: -1, maxChars: 99 })).toEqual({ rows: 4, cols: 1, maxChars: 16 });
  });

  it('ignores non-numbers', () => {
    expect(normalizeTileLayout({ rows: 'x' as unknown as number })).toEqual(DEFAULT_TILE_LAYOUT);
  });
});

describe('tile variables', () => {
  const layout = { rows: 2, cols: 3, maxChars: 7 };

  it('defines one variable per key, named by row and key', () => {
    const ids = tileVariableDefinitions(layout).map((d) => d.variableId);
    expect(ids).toEqual([
      'prompter_tile_1_1', 'prompter_tile_1_2', 'prompter_tile_1_3',
      'prompter_tile_2_1', 'prompter_tile_2_2', 'prompter_tile_2_3',
    ]);
  });

  it('fills each key from the published reading position', () => {
    const state: Partial<PcoState> = {
      prompter: { enabled: false, scrolling: true, speed: 40, fontSize: 72, script: SCRIPT },
      prompterReading: { charIndex: SCRIPT.indexOf('Tonight'), source: 'primary', reporters: 1 },
    };
    const v = tileVariableValues(state, layout);
    expect(v.prompter_tile_1_1).toBe('Tonight');
    expect(v.prompter_tile_1_2).toBe('we');
    // Three keys a row: row 2 carries on with "ate the | extrao- | rdinary".
    expect(v.prompter_tile_2_1).toBe('ate the');
    expect(v.prompter_tile_2_3).toBe('rdinary');
  });

  it('blanks every key when no display is reporting', () => {
    const state: Partial<PcoState> = {
      prompter: { enabled: false, scrolling: false, speed: 40, fontSize: 72, script: SCRIPT },
      prompterReading: { charIndex: null, source: null, reporters: 0 },
    };
    expect(Object.values(tileVariableValues(state, layout)).every((x) => x === '')).toBe(true);
  });

  it('blanks every key against an older PConAir that sends no reading position', () => {
    const state: Partial<PcoState> = {
      prompter: { enabled: false, scrolling: false, speed: 40, fontSize: 72, script: SCRIPT },
    };
    expect(Object.values(tileVariableValues(state, layout)).every((x) => x === '')).toBe(true);
  });
});

describe('reading-position status variables', () => {
  it('are defined', () => {
    const ids = VARIABLE_DEFINITIONS.map((d) => d.variableId);
    expect(ids).toEqual(expect.arrayContaining(['prompter_reading_text', 'prompter_reading_percent', 'prompter_reading_source']));
  });

  it('report the line, progress and which display it comes from', () => {
    const at = SCRIPT.indexOf('Tonight');
    const v = stateToVariables(
      {
        prompter: { enabled: false, scrolling: true, speed: 40, fontSize: 72, script: SCRIPT },
        prompterReading: { charIndex: at, source: 'display', reporters: 2 },
      },
      true
    );
    expect(String(v.prompter_reading_text).startsWith('Tonight we celebrate')).toBe(true);
    expect(v.prompter_reading_percent).toBe(String(Math.round((at / SCRIPT.length) * 100)));
    expect(v.prompter_reading_source).toBe('display');
  });

  it('say "none" with nothing reporting', () => {
    const v = stateToVariables({ prompter: { enabled: false, scrolling: false, speed: 40, fontSize: 72, script: SCRIPT } }, true);
    expect(v.prompter_reading_source).toBe('none');
    expect(v.prompter_reading_text).toBe('');
    expect(v.prompter_reading_percent).toBe('');
  });
});

describe('Prompter Text presets', () => {
  it('ships one button per key in the configured layout, each showing its tile', () => {
    const presets = buildPresets([], { rows: 2, cols: 16, maxChars: 7 });
    const tiles = Object.entries(presets).filter(([, p]) => p.category === 'Prompter Text');
    expect(tiles).toHaveLength(32);
    const first = presets['prompter_tile_1_1'] as { style: { text: string } };
    expect(first.style.text).toBe('$(pconair:prompter_tile_1_1)');
  });

  it('defaults to the Stream Deck Studio layout', () => {
    const tiles = Object.values(buildPresets()).filter((p) => p.category === 'Prompter Text');
    expect(tiles).toHaveLength(32);
  });
});
