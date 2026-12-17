import { describe, expect, it } from 'vitest'
import { PRIORITY_CONFIG, priorityConfig, scoreAll, scoreWord } from './priority.ts'
import type { LookupEvent } from './types.ts'

// Local noon avoids any edge-of-day ambiguity.
const NOW = new Date(2026, 11, 16, 12)
const ev = (date: string, textId: string): Pick<LookupEvent, 'date' | 'textId'> => ({ date, textId })

describe('scoreWord', () => {
  it('counts duplicate lookups in the same session (day) only once', () => {
    const once = scoreWord([ev('2026-12-16', 'a')], '1', NOW)
    const repeated = scoreWord([ev('2026-12-16', 'a'), ev('2026-12-16', 'a'), ev('2026-12-16', 'a')], '1', NOW)
    expect(repeated.priorityScore).toBeCloseTo(once.priorityScore)
    expect(repeated.priorityScore).toBeCloseTo(1.8) // DecaySum 1 × 1.0 × 1.8
    expect(repeated.lifetimeLookupCount).toBe(1)
    expect(repeated.totalLookups).toBe(3)
    expect(repeated.isHighValue).toBe(false)
  })

  const pattern = [ev('2026-12-16', 'a'), ev('2026-11-16', 'b')] // today and 30 days ago, 2 texts

  it('flags an HSK 3 word looked up today and 30 days ago across 2 texts', () => {
    const s = scoreWord(pattern, '3', NOW)
    // (1 + 2^(-30/180)) × 1.25 × 1.5 ≈ 3.546
    expect(s.priorityScore).toBeCloseTo((1 + 2 ** (-30 / 180)) * 1.25 * 1.5)
    expect(s.priorityScore).toBeGreaterThanOrEqual(2.5)
    expect(s.isHighValue).toBe(true)
  })

  it('keeps a Not-in-HSK word with the same pattern below the threshold', () => {
    const s = scoreWord(pattern, null, NOW)
    expect(s.priorityScore).toBeCloseTo((1 + 2 ** (-30 / 180)) * 1.25 * 0.5) // ≈ 1.18
    expect(s.priorityScore).toBeLessThan(2.5)
    expect(s.isHighValue).toBe(false)
  })

  it('decays a flagged word below the threshold after 180 days', () => {
    const later = new Date(2027, 5, 14, 12) // 180 days after 2026-12-16
    const s = scoreWord(pattern, '3', later)
    expect(s.priorityScore).toBeCloseTo((2 ** (-180 / 180) + 2 ** (-210 / 180)) * 1.25 * 1.5) // ≈ 1.77
    expect(s.isHighValue).toBe(false)
  })

  it('caps the context bonus at 5 distinct texts (2.0×)', () => {
    const many = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((t) => ev('2026-12-16', t))
    expect(scoreWord(many, '1', NOW).priorityScore).toBeCloseTo(1 * 2.0 * 1.8)
    expect(scoreWord(many, '1', NOW).distinctTexts).toBe(7)
  })

  it('applies every HSK weight', () => {
    const one = [ev('2026-12-16', 'a')]
    const weights: [string | null, number][] = [
      ['1', 1.8], ['2', 1.8], ['3', 1.5], ['4', 1.5], ['5', 1.2], ['6', 1.2], ['7-9', 0.85], [null, 0.5],
    ]
    for (const [hsk, w] of weights) expect(scoreWord(one, hsk, NOW).priorityScore).toBeCloseTo(w)
  })

  it('respects threshold and half-life overrides from settings', () => {
    const config = priorityConfig({ priorityThreshold: 1, priorityHalfLifeDays: 30 })
    const s = scoreWord([ev('2026-11-16', 'a')], null, NOW, config)
    expect(s.priorityScore).toBeCloseTo(0.5 * 0.5) // one half-life old
    expect(priorityConfig({ priorityThreshold: -1, priorityHalfLifeDays: NaN })).toEqual(PRIORITY_CONFIG)
    expect(scoreWord([ev('2026-12-16', 'a')], null, NOW, config).isHighValue).toBe(false)
    expect(scoreWord([ev('2026-12-16', 'a'), ev('2026-12-15', 'a')], null, NOW, config).isHighValue).toBe(false)
    expect(scoreWord([ev('2026-12-16', 'a'), ev('2026-12-15', 'b')], null, NOW, config).isHighValue).toBe(true)
  })
})

describe('scoreAll', () => {
  it('groups by word and uses the latest lookup’s HSK level', () => {
    const rows: LookupEvent[] = [
      { key: '银行', textId: 'a', date: '2026-12-15', createdAt: 1, hsk: null },
      { key: '银行', textId: 'a', date: '2026-12-16', createdAt: 2, hsk: '3' },
      { key: '学生', textId: 'b', date: '2026-12-16', createdAt: 3, hsk: '1' },
    ]
    const scores = scoreAll(rows, NOW)
    expect(scores.get('银行')?.priorityScore).toBeCloseTo((1 + 2 ** (-1 / 180)) * 1.5)
    expect(scores.get('学生')?.lifetimeLookupCount).toBe(1)
  })
})
