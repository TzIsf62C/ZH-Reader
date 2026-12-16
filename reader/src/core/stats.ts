import { addDays, weekStart } from './dates.ts'
import type { GoalEntry, ReadingSession, WordStat } from './types.ts'

export type WordStatus = 'new' | 'learned'

export function wordStatus(timesRead: number, threshold: number): WordStatus {
  return timesRead >= threshold ? 'learned' : 'new'
}

/** Goal in effect for a week: the latest entry that started on or before it. */
export function goalForWeek(week: string, history: GoalEntry[]): number {
  const sorted = [...history].sort((a, b) => a.weekStart.localeCompare(b.weekStart))
  let goal = sorted[0]?.goalDays ?? 3
  for (const e of sorted) if (e.weekStart <= week) goal = e.goalDays
  return goal
}

/** Sets the goal from the given week onward without touching earlier weeks. */
export function setGoalFromWeek(history: GoalEntry[], week: string, goalDays: number): GoalEntry[] {
  const kept = history.filter((e) => e.weekStart < week)
  return [...kept, { weekStart: week, goalDays }].sort((a, b) => a.weekStart.localeCompare(b.weekStart))
}

export function readingDates(sessions: ReadingSession[]): Set<string> {
  return new Set(sessions.filter((s) => !s.undone).map((s) => s.completedDate))
}

export interface WeekResult {
  weekStart: string
  days: string[]
  daysRead: number
  goal: number
  met: boolean
  current: boolean
}

export function weekResult(
  week: string,
  dates: Set<string>,
  history: GoalEntry[],
  today: string,
): WeekResult {
  const days = Array.from({ length: 7 }, (_, i) => addDays(week, i)).filter((d) => dates.has(d))
  const goal = goalForWeek(week, history)
  return {
    weekStart: week,
    days,
    daysRead: days.length,
    goal,
    met: days.length >= goal,
    current: week === weekStart(today),
  }
}

/** Newest first, from the week of the first reading up to the current week. */
export function weeklyHistory(
  sessions: ReadingSession[],
  history: GoalEntry[],
  today: string,
): WeekResult[] {
  const dates = readingDates(sessions)
  const thisWeek = weekStart(today)
  const first = [...dates].sort()[0]
  const results: WeekResult[] = []
  if (!first) return [weekResult(thisWeek, dates, history, today)]
  for (let w = thisWeek; w >= weekStart(first); w = addDays(w, -7)) {
    results.push(weekResult(w, dates, history, today))
  }
  return results
}

export interface Totals {
  textsFinished: number
  totalExposures: number
  newWords: number
  learnedWords: number
}

export function computeTotals(
  sessions: ReadingSession[],
  stats: WordStat[],
  threshold: number,
): Totals {
  const active = sessions.filter((s) => !s.undone)
  let newWords = 0
  let learnedWords = 0
  let totalExposures = 0
  for (const w of stats) {
    totalExposures += w.timesRead
    if (wordStatus(w.timesRead, threshold) === 'learned') learnedWords++
    else newWords++
  }
  return {
    textsFinished: new Set(active.map((s) => s.textId)).size,
    totalExposures,
    newWords,
    learnedWords,
  }
}

/** How many weeks met their goal, the current week included once it is met. */
export function goalMetCount(weeks: WeekResult[]): number {
  return weeks.filter((w) => w.met).length
}

/** What the Stats page range switch shows. */
export type StatsRange = 'all' | '4w' | '7d'

/** An inclusive span of local dates. */
export interface DateSpan {
  start: string
  end: string
}

/** The last `n` days, oldest first, ending with today. */
export function lastDays(today: string, n: number): DateSpan[] {
  return Array.from({ length: n }, (_, i) => {
    const d = addDays(today, i - n + 1)
    return { start: d, end: d }
  })
}

/** The current week (Monday start, up to today) and the `n - 1` full weeks before it, oldest first. */
export function lastWeeks(today: string, n: number): DateSpan[] {
  const thisWeek = weekStart(today)
  return Array.from({ length: n }, (_, i) => {
    const start = addDays(thisWeek, (i - n + 1) * 7)
    return { start, end: i === n - 1 ? today : addDays(start, 6) }
  })
}

/**
 * Reading history rebuilt from the sessions, which keep each finish's date and word counts.
 * Undone sessions are left out; "learned" uses the threshold given, so changing the
 * threshold redraws the history.
 */
export interface Replay {
  /** Word key → the date it was first read. */
  wordFirstRead: Map<string, string>
  /** Word key → the date its reads reached the learned threshold. */
  wordLearned: Map<string, string>
  /** Text id → the date it was first finished. Later re-reads are not new texts. */
  textFirstFinished: Map<string, string>
  /** Date → word exposures added by finishes that day. */
  exposuresByDate: Map<string, number>
  /** The first reading date, if any. */
  firstDate: string | null
}

export function replaySessions(sessions: ReadingSession[], threshold: number): Replay {
  const active = sessions
    .filter((s) => !s.undone)
    .sort((a, b) => a.completedDate.localeCompare(b.completedDate) || (a.id ?? 0) - (b.id ?? 0))
  const reads = new Map<string, number>()
  const replay: Replay = {
    wordFirstRead: new Map(),
    wordLearned: new Map(),
    textFirstFinished: new Map(),
    exposuresByDate: new Map(),
    firstDate: active[0]?.completedDate ?? null,
  }
  for (const s of active) {
    const date = s.completedDate
    if (!replay.textFirstFinished.has(s.textId)) replay.textFirstFinished.set(s.textId, date)
    let exposures = 0
    for (const [key, count] of Object.entries(s.counts)) {
      exposures += count
      const before = reads.get(key) ?? 0
      const after = before + count
      if (before === 0 && after > 0) replay.wordFirstRead.set(key, date)
      if (before < threshold && after >= threshold) replay.wordLearned.set(key, date)
      reads.set(key, after)
    }
    replay.exposuresByDate.set(date, (replay.exposuresByDate.get(date) ?? 0) + exposures)
  }
  return replay
}

function countIn(dates: Iterable<string>, span: DateSpan | null): number {
  let n = 0
  for (const d of dates) if (!span || (d >= span.start && d <= span.end)) n++
  return n
}

/**
 * Words first read in the span (or ever, when null) that were still New at its end:
 * read fewer times than the learned threshold.
 */
function newWordsIn(replay: Replay, span: DateSpan | null): number {
  let n = 0
  for (const [key, first] of replay.wordFirstRead) {
    if (span && (first < span.start || first > span.end)) continue
    const learned = replay.wordLearned.get(key)
    if (!learned || (span && learned > span.end)) n++
  }
  return n
}

export interface RangeTotals {
  /** Texts finished for the first time in the range. */
  texts: number
  /** Word exposures added in the range (not shown yet; kept for a future achievements view). */
  exposures: number
  /** Words first read in the range and still New at its end. */
  newWords: number
  /** Words that reached the learned threshold in the range. */
  learnedWords: number
}

/** Totals for a span of dates, or for all time when `span` is null. With null, New + Learned = every word read. */
export function rangeTotals(replay: Replay, span: DateSpan | null): RangeTotals {
  let exposures = 0
  for (const [d, n] of replay.exposuresByDate) if (!span || (d >= span.start && d <= span.end)) exposures += n
  return {
    texts: countIn(replay.textFirstFinished.values(), span),
    exposures,
    newWords: newWordsIn(replay, span),
    learnedWords: countIn(replay.wordLearned.values(), span),
  }
}

/** The span a range covers; null means all time. */
export function rangeSpan(range: StatsRange, today: string): DateSpan | null {
  if (range === 'all') return null
  const buckets = range === '4w' ? lastWeeks(today, 4) : lastDays(today, 7)
  return { start: buckets[0].start, end: today }
}

export interface WordBucket extends DateSpan {
  newWords: number
  learnedWords: number
}

export function wordBuckets(replay: Replay, spans: DateSpan[]): WordBucket[] {
  return spans.map((span) => {
    const t = rangeTotals(replay, span)
    return { ...span, newWords: t.newWords, learnedWords: t.learnedWords }
  })
}

export interface WordPoint {
  date: string
  /** Words read so far that are still New (under the learned threshold). */
  newWords: number
  learned: number
}

function daysFrom(first: string, today: string): string[] {
  const days: string[] = []
  for (let d = first; d <= today; d = addDays(d, 1)) days.push(d)
  return days
}

function perDay(dates: Iterable<string>): Map<string, number> {
  const m = new Map<string, number>()
  for (const d of dates) m.set(d, (m.get(d) ?? 0) + 1)
  return m
}

/** Daily counts of New and Learned words, from the first reading to today. */
export function wordSeries(replay: Replay, today: string): WordPoint[] {
  if (!replay.firstDate) return []
  const read = perDay(replay.wordFirstRead.values())
  const learned = perDay(replay.wordLearned.values())
  let r = 0
  let l = 0
  return daysFrom(replay.firstDate, today).map((date) => {
    r += read.get(date) ?? 0
    l += learned.get(date) ?? 0
    return { date, newWords: r - l, learned: l }
  })
}

/** Text difficulty bands for the texts chart: HSK 7–9 is one band. */
export const TEXT_LEVELS = ['1', '2', '3', '4', '5', '6', '7-9', 'unknown'] as const
export type TextLevel = (typeof TEXT_LEVELS)[number]

const HSK_BANDS: TextLevel[] = ['1', '2', '3', '4', '5', '6', '7-9']

/**
 * A text's approximate HSK level: its quiz's reader level when it has one, otherwise the
 * same rule the preprocessor uses (the lowest level at which words of that level or lower
 * make up 90% of the HSK-levelled words), worked out from the text's HSK coverage.
 */
export function textLevel(quizLevel: string | undefined, hskCoverage: Record<string, number> | undefined): TextLevel {
  const m = quizLevel?.match(/HSK\s*(\d)/i)
  if (m) {
    const n = Number(m[1])
    if (n >= 7) return '7-9'
    if (n >= 1) return String(n) as TextLevel
  }
  if (!hskCoverage) return 'unknown'
  const total = HSK_BANDS.reduce((sum, l) => sum + (hskCoverage[l] ?? 0), 0)
  if (total <= 0) return 'unknown'
  let covered = 0
  for (const l of HSK_BANDS) {
    covered += hskCoverage[l] ?? 0
    if (covered / total >= 0.9 - 1e-9) return l
  }
  return '7-9'
}

export type LevelCounts = Record<TextLevel, number>

const emptyLevels = (): LevelCounts =>
  Object.fromEntries(TEXT_LEVELS.map((l) => [l, 0])) as LevelCounts

export interface TextPoint {
  date: string
  levels: LevelCounts
}

/** Daily running totals of texts read, split by level, from the first reading to today. */
export function textSeries(replay: Replay, levelOf: (textId: string) => TextLevel, today: string): TextPoint[] {
  if (!replay.firstDate) return []
  const byDate = new Map<string, TextLevel[]>()
  for (const [id, d] of replay.textFirstFinished) byDate.set(d, [...(byDate.get(d) ?? []), levelOf(id)])
  const running = emptyLevels()
  return daysFrom(replay.firstDate, today).map((date) => {
    for (const l of byDate.get(date) ?? []) running[l]++
    return { date, levels: { ...running } }
  })
}

/** Texts first finished in the span (or ever, when null), by level. */
export function textLevelCounts(
  replay: Replay,
  levelOf: (textId: string) => TextLevel,
  span: DateSpan | null,
): LevelCounts {
  const counts = emptyLevels()
  for (const [id, d] of replay.textFirstFinished) if (!span || (d >= span.start && d <= span.end)) counts[levelOf(id)]++
  return counts
}

export interface TextBucket extends DateSpan {
  levels: LevelCounts
}

export function textBuckets(replay: Replay, levelOf: (textId: string) => TextLevel, spans: DateSpan[]): TextBucket[] {
  return spans.map((span) => ({ ...span, levels: textLevelCounts(replay, levelOf, span) }))
}
