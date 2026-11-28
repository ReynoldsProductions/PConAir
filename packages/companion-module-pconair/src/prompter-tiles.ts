import type { CompanionVariableDefinition, CompanionVariableValues } from '@companion-module/base'
import type { PcoState } from './client.js'

/**
 * Prompter text across Companion buttons.
 *
 * PConAir publishes where the talent is reading as a character offset
 * (`prompterReading.charIndex`, reported by the prompter display itself). From
 * there this module lays the script out over a grid of keys, one variable per
 * key, so a row of buttons reads as a line of text: row 1 starts at the line
 * on the reading marker, and later rows carry on from it.
 *
 * Keys hold whole words. Short words share a key when they fit; a word longer
 * than one key is split with a hyphen. Laying out by words rather than slicing
 * a fixed number of characters keeps every key readable on its own, since a
 * key's text is centred and sized independently of its neighbours.
 */

export interface TileLayout {
  rows: number
  cols: number
  /** Most characters on one key (spaces included). */
  maxChars: number
}

/** Stream Deck Studio: two rows of 16 keys. */
export const DEFAULT_TILE_LAYOUT: TileLayout = { rows: 2, cols: 16, maxChars: 7 }

export const TILE_LIMITS = {
  rows: { min: 1, max: 4 },
  cols: { min: 1, max: 16 },
  maxChars: { min: 3, max: 16 },
} as const

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback
  return Math.max(min, Math.min(max, Math.round(raw)))
}

export function normalizeTileLayout(raw: Partial<TileLayout>): TileLayout {
  return {
    rows: clampInt(raw.rows, TILE_LIMITS.rows.min, TILE_LIMITS.rows.max, DEFAULT_TILE_LAYOUT.rows),
    cols: clampInt(raw.cols, TILE_LIMITS.cols.min, TILE_LIMITS.cols.max, DEFAULT_TILE_LAYOUT.cols),
    maxChars: clampInt(raw.maxChars, TILE_LIMITS.maxChars.min, TILE_LIMITS.maxChars.max, DEFAULT_TILE_LAYOUT.maxChars),
  }
}

/** Split a word too long for one key into hyphenated pieces. */
function chunkWord(word: string, maxChars: number): string[] {
  if (word.length <= maxChars) return [word]
  const pieces: string[] = []
  let rest = word
  while (rest.length > maxChars) {
    pieces.push(rest.slice(0, maxChars - 1) + '-')
    rest = rest.slice(maxChars - 1)
  }
  if (rest) pieces.push(rest)
  return pieces
}

/**
 * The script from `charIndex` onwards, laid out as rows × cols key labels.
 * Always returns the full grid; unused keys are ''.
 */
export function layoutTiles(script: string, charIndex: number | null, layout: TileLayout): string[][] {
  const total = layout.rows * layout.cols
  const tiles: string[] = []

  if (charIndex !== null && script) {
    let start = Math.max(0, Math.min(script.length, charIndex))
    // A report always lands on a word start; if one ever lands mid-word, back
    // up rather than show half a word. (At the very end there is no word.)
    if (start < script.length && /\S/.test(script[start])) {
      while (start > 0 && !/\s/.test(script[start - 1])) start--
    }
    // Enough text for a full grid even if every key held one character.
    const window = script.slice(start, start + total * (layout.maxChars + 1))
    const words = window.split(/\s+/).filter(Boolean)

    let current = ''
    outer: for (const word of words) {
      for (const piece of chunkWord(word, layout.maxChars)) {
        if (current === '') {
          current = piece
        } else if (current.length + 1 + piece.length <= layout.maxChars) {
          current += ' ' + piece
        } else {
          tiles.push(current)
          current = piece
          if (tiles.length >= total) break outer
        }
      }
    }
    if (current && tiles.length < total) tiles.push(current)
  }

  const rows: string[][] = []
  for (let r = 0; r < layout.rows; r++) {
    const row: string[] = []
    for (let c = 0; c < layout.cols; c++) row.push(tiles[r * layout.cols + c] ?? '')
    rows.push(row)
  }
  return rows
}

/** Roughly one line of script from the reading position, cut at a word, for a single wide button. */
export function readingText(script: string, charIndex: number | null, maxChars = 80): string {
  if (charIndex === null || !script) return ''
  const words = script.slice(Math.max(0, charIndex), charIndex + maxChars * 2).split(/\s+/).filter(Boolean)
  let out = ''
  for (const w of words) {
    const next = out ? out + ' ' + w : w
    if (next.length > maxChars) break
    out = next
  }
  return out
}

export function tileVariableId(row: number, col: number): string {
  return `prompter_tile_${row}_${col}`
}

export function tileVariableDefinitions(layout: TileLayout): CompanionVariableDefinition[] {
  const defs: CompanionVariableDefinition[] = []
  for (let r = 1; r <= layout.rows; r++) {
    for (let c = 1; c <= layout.cols; c++) {
      defs.push({ variableId: tileVariableId(r, c), name: `Prompter Text: Row ${r} Key ${c}` })
    }
  }
  return defs
}

export function tileVariableValues(state: Partial<PcoState>, layout: TileLayout): CompanionVariableValues {
  const rows = layoutTiles(state.prompter?.script ?? '', state.prompterReading?.charIndex ?? null, layout)
  const values: CompanionVariableValues = {}
  rows.forEach((row, r) => {
    row.forEach((text, c) => {
      values[tileVariableId(r + 1, c + 1)] = text
    })
  })
  return values
}
