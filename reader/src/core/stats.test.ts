import { describe, expect, it } from 'vitest'
import { addDays, localDateString, weekStart } from './dates.ts'
import {
  computeTotals,
  goalForWeek,
  goalMetCount,
  lastDays,
  lastWeeks,
  rangeSpan,
  rangeTotals,
  replaySessions,
  textBuckets,
  textLevel,
  textLevelCounts,
  textSeries,
  wordBuckets,
  wordSeries,
  setGoalFromWeek,
  weekResult,
  weeklyHistory,
  wordStatus,
  readingDates,
} from './stats.ts'
import type { TextLevel } from './stats.ts'
import type { GoalEntry, ReadingSession, WordStat } from './types.ts'

const session = (date: string, undone = false, id = 1): ReadingSession => ({
  id,
  textId: 't',
  completedDate: date,
  wordCount: 1,
  undone,
  counts: {},
})

describe('dates', () => {
  it('formats local dates without UTC shift', () => {
    expect(localDateString(new Date(2026, 10, 22, 23, 59))).toBe('2026-11-22')
    expect(localDateString(new Date(2026, 0, 1, 0, 5))).toBe('2026-01-01')
  })

  it('weeks run Monday to Sunday', () => {
    expect(weekStart('2026-11-22')).toBe('2026-11-16') // Sunday
    expect(weekStart('2026-11-16')).toBe('2026-11-16') // Monday
    expect(weekStart('2026-11-18')).toBe('2026-11-16')
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
  })
})

describe('word status', () => {
  it('is New below the threshold and Learned at or above it', () => {
    expect(wordStatus(9, 10)).toBe('new')
    expect(wordStatus(10, 10)).toBe('learned')
    expect(wordStatus(9, 5)).toBe('learned')
  })
})

describe('weekly goal', () => {
  const history: GoalEntry[] = [{ weekStart: '1970-01-05', goalDays: 3 }]

  it('counts two readings on one day as one goal day', () => {
    const dates = readingDates([session('2026-11-17', false, 1), session('2026-11-17', false, 2)])
    const r = weekResult('2026-11-16', dates, history, '2026-11-18')
    expect(r.daysRead).toBe(1)
    expect(r.met).toBe(false)
  })

  it('ignores undone sessions', () => {
    const dates = readingDates([session('2026-11-17', true)])
    expect(weekResult('2026-11-16', dates, history, '2026-11-18').daysRead).toBe(0)
  })

  it('meets the goal when distinct days reach the target', () => {
    const sessions = ['2026-11-16', '2026-11-18', '2026-11-22'].map((d, i) => session(d, false, i))
    const r = weekResult('2026-11-16', readingDates(sessions), history, '2026-11-22')
    expect(r.met).toBe(true)
  })

  it('changing the goal does not alter earlier weeks', () => {
    const sessions = ['2026-11-02', '2026-11-03', '2026-11-04'].map((d, i) => session(d, false, i))
    const before = weeklyHistory(sessions, history, '2026-11-18')
    const updated = setGoalFromWeek(history, '2026-11-16', 5)
    const after = weeklyHistory(sessions, updated, '2026-11-18')
    const pastBefore = before.find((w) => w.weekStart === '2026-11-02')!
    const pastAfter = after.find((w) => w.weekStart === '2026-11-02')!
    expect(pastAfter).toEqual(pastBefore)
    expect(pastAfter.met).toBe(true)
    expect(after[0].goal).toBe(5)
    expect(goalForWeek('2026-11-09', updated)).toBe(3)
    expect(goalForWeek('2026-11-23', updated)).toBe(5)
  })

  it('lists weeks newest first including empty weeks', () => {
    const res = weeklyHistory([session('2026-11-02')], history, '2026-11-18')
    expect(res.map((w) => w.weekStart)).toEqual(['2026-11-16', '2026-11-09', '2026-11-02'])
    expect(res[0].current).toBe(true)
  })
})

describe('totals', () => {
  it('splits unique words by status', () => {
    const stat = (key: string, timesRead: number): WordStat => ({
      key,
      simp: key,
      trad: key,
      py: '',
      def: '',
      hsk: null,
      timesRead,
      firstRead: '',
      lastRead: '',
    })
    const totals = computeTotals([session('2026-11-02')], [stat('a', 9), stat('b', 10), stat('c', 25)], 10)
    expect(totals).toEqual({ textsFinished: 1, totalExposures: 44, newWords: 1, learnedWords: 2 })
  })
})

const read = (
  id: number,
  date: string,
  textId: string,
  counts: Record<string, number>,
  undone = false,
): ReadingSession => ({
  id,
  textId,
  completedDate: date,
  wordCount: Object.values(counts).reduce((a, b) => a + b, 0),
  undone,
  counts,
})

describe('goal met count', () => {
  it('counts met weeks including the current one', () => {
    const history: GoalEntry[] = [{ weekStart: '1970-01-05', goalDays: 1 }]
    const sessions = ['2026-11-02', '2026-11-17'].map((d, i) => session(d, false, i))
    expect(goalMetCount(weeklyHistory(sessions, history, '2026-11-18'))).toBe(2)
  })
})

describe('date buckets', () => {
  it('7 days ends today', () => {
    const days = lastDays('2026-12-16', 7)
    expect(days.map((d) => d.start)).toEqual([
      '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13', '2026-12-14', '2026-12-15', '2026-12-16',
    ])
  })

  it('4 weeks are Monday-based, the last one ending today', () => {
    const weeks = lastWeeks('2026-12-16', 4) // a Wednesday
    expect(weeks[0]).toEqual({ start: '2026-11-23', end: '2026-11-29' })
    expect(weeks[3]).toEqual({ start: '2026-12-14', end: '2026-12-16' })
    expect(rangeSpan('4w', '2026-12-16')).toEqual({ start: '2026-11-23', end: '2026-12-16' })
    expect(rangeSpan('all', '2026-12-16')).toBeNull()
  })
})

describe('replay', () => {
  const sessions = [
    read(1, '2026-12-01', 'a', { x: 3, y: 1 }),
    read(2, '2026-12-03', 'b', { x: 2, z: 5 }),
    read(3, '2026-12-03', 'a', { y: 4 }), // a re-read
    read(4, '2026-12-05', 'c', { w: 9 }, true), // undone
  ]
  const replay = replaySessions(sessions, 5)

  it('dates first reads, learning and first finishes, ignoring undone sessions', () => {
    expect([...replay.wordFirstRead]).toEqual([['x', '2026-12-01'], ['y', '2026-12-01'], ['z', '2026-12-03']])
    expect([...replay.wordLearned].sort()).toEqual([['x', '2026-12-03'], ['y', '2026-12-03'], ['z', '2026-12-03']])
    expect([...replay.textFirstFinished]).toEqual([['a', '2026-12-01'], ['b', '2026-12-03']])
    expect(replay.firstDate).toBe('2026-12-01')
  })

  it('totals a range and all time', () => {
    expect(rangeTotals(replay, null)).toEqual({ texts: 2, exposures: 15, newWords: 0, learnedWords: 3 })
    expect(rangeTotals(replay, { start: '2026-12-02', end: '2026-12-16' })).toEqual({
      texts: 1,
      exposures: 11,
      newWords: 0,
      learnedWords: 3,
    })
    // x and y were first read on Dec 1 and were still New at the end of that day.
    expect(rangeTotals(replay, { start: '2026-12-01', end: '2026-12-01' })).toMatchObject({ newWords: 2, learnedWords: 0 })
  })

  it('a lower threshold redraws learning history', () => {
    expect(replaySessions(sessions, 3).wordLearned.get('x')).toBe('2026-12-01')
  })

  it('builds daily running series and buckets', () => {
    const series = wordSeries(replay, '2026-12-04')
    expect(series.map((p) => [p.date, p.newWords, p.learned])).toEqual([
      ['2026-12-01', 2, 0],
      ['2026-12-02', 2, 0],
      ['2026-12-03', 0, 3],
      ['2026-12-04', 0, 3],
    ])
    const days = lastDays('2026-12-04', 7)
    expect(wordBuckets(replay, days).map((b) => [b.newWords, b.learnedWords])).toEqual([
      [0, 0], [0, 0], [0, 0], [2, 0], [0, 0], [0, 3], [0, 0],
    ])
    const levelOf = (id: string): TextLevel => (id === 'a' ? '2' : 'unknown')
    expect(textBuckets(replay, levelOf, days).map((b) => [b.levels['2'], b.levels.unknown])).toEqual([
      [0, 0], [0, 0], [0, 0], [1, 0], [0, 0], [0, 1], [0, 0],
    ])
    expect(textLevelCounts(replay, levelOf, null)).toMatchObject({ '2': 1, unknown: 1, '3': 0 })
    const texts = textSeries(replay, levelOf, '2026-12-03')
    expect(texts.at(-1)!.levels['2']).toBe(1)
    expect(texts.at(-1)!.levels.unknown).toBe(1)
    expect(texts[0].levels.unknown).toBe(0)
  })

  it('is empty with no reading', () => {
    expect(wordSeries(replaySessions([], 10), '2026-12-16')).toEqual([])
  })
})

describe('text level', () => {
  it('uses the quiz level when there is one', () => {
    expect(textLevel('HSK3', undefined)).toBe('3')
    expect(textLevel('HSK7-9', { '1': 1 })).toBe('7-9')
  })

  it('falls back to the 90% coverage rule, ignoring non-HSK words', () => {
    const coverage = { '1': 0.493, '2': 0.1346, '3': 0.2535, '4': 0.0594, none: 0.0297, '7-9': 0.0297 }
    expect(textLevel(undefined, coverage)).toBe('3')
    expect(textLevel(undefined, { '1': 0.5, '6': 0.1, '7-9': 0.4 })).toBe('7-9')
    expect(textLevel(undefined, { none: 1 })).toBe('unknown')
    expect(textLevel(undefined, undefined)).toBe('unknown')
  })
})
