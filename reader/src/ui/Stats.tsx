import { useLiveQuery } from 'dexie-react-hooks'
import { useMemo, useState } from 'react'
import { formatShortDate, formatWeekday, localDateString, weekDays, weekStart } from '../core/dates.ts'
import {
  TEXT_LEVELS,
  goalForWeek,
  goalMetCount,
  lastDays,
  lastWeeks,
  rangeSpan,
  rangeTotals,
  readingDates,
  replaySessions,
  setGoalFromWeek,
  textBuckets,
  textLevel,
  textSeries,
  weeklyHistory,
  wordBuckets,
  wordSeries,
  type DateSpan,
  type StatsRange,
  type TextLevel,
} from '../core/stats.ts'
import { db, updateSettings } from '../db/db.ts'
import { GroupedBarChart, LineChart, StackedAreaChart, type BarGroup, type Series } from './charts.tsx'
import { useSettings } from './hooks.ts'

const fmt = (n: number) => n.toLocaleString()

const DAY_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

const RANGES: { id: StatsRange; label: string }[] = [
  { id: 'all', label: 'All Time' },
  { id: '4w', label: '4 Weeks' },
  { id: '7d', label: '7 Days' },
]

const PROFICIENCY = [
  { value: 1250, label: 'Upper Intermediate' },
  { value: 2500, label: 'Advanced' },
  { value: 5000, label: 'Master' },
]

const LEVEL_SERIES: Series[] = TEXT_LEVELS.map((l, i) => ({
  name: l === 'unknown' ? 'Unknown level' : `HSK ${l.replace('-', '–')}`,
  color: l === 'unknown' ? 'var(--series-neutral)' : `var(--series-${i + 1})`,
}))

const WORD_SERIES_ALL: Series[] = [
  { name: 'Unique words read', color: 'var(--series-1)' },
  { name: 'Words learned', color: 'var(--series-2)' },
]
const WORD_SERIES_NEW: Series[] = [
  { name: 'New words read', color: 'var(--series-1)' },
  { name: 'New words learned', color: 'var(--series-2)' },
]
const TEXT_SERIES_NEW: Series[] = [{ name: 'New texts read', color: 'var(--series-1)' }]

/** Text id → approximate HSK level, from the quiz level or the text's HSK coverage. */
async function loadTextLevels(): Promise<Map<string, TextLevel>> {
  const levels = new Map<string, TextLevel>()
  const metas = await db.texts.toArray()
  const coverage = new Map(metas.map((m) => [m.textId, m.hskCoverage]))
  await db.textData.each((row) => {
    levels.set(row.textId, textLevel(row.data.quiz?.level, coverage.get(row.textId) ?? row.data.stats?.hskCoverage))
  })
  return levels
}

function bucketLabels(range: StatsRange, spans: DateSpan[]): Pick<BarGroup, 'label' | 'title'>[] {
  return spans.map((s, i) => {
    const current = i === spans.length - 1
    if (range === '7d') {
      return { label: current ? 'Today' : formatWeekday(s.start), title: current ? 'Today' : formatShortDate(s.start) }
    }
    return {
      label: current ? 'This wk' : formatShortDate(s.start),
      title: current ? 'This week' : `Week of ${formatShortDate(s.start)}`,
    }
  })
}

export default function Stats() {
  const settings = useSettings()
  const sessions = useLiveQuery(() => db.readingSessions.toArray(), [])
  const levels = useLiveQuery(() => loadTextLevels(), [])
  const [range, setRange] = useState<StatsRange>('all')
  const threshold = settings.learnedThreshold
  const replay = useMemo(() => replaySessions(sessions ?? [], threshold), [sessions, threshold])

  if (!sessions) return null
  const today = localDateString()
  const thisWeek = weekStart(today)
  const dates = readingDates(sessions)
  const goal = goalForWeek(thisWeek, settings.goalHistory)
  const days = weekDays(thisWeek)
  const daysRead = days.filter((d) => dates.has(d)).length
  const metCount = goalMetCount(weeklyHistory(sessions, settings.goalHistory, today))
  const totals = rangeTotals(replay, rangeSpan(range, today))
  const levelOf = (id: string): TextLevel => levels?.get(id) ?? 'unknown'
  const spans = range === '4w' ? lastWeeks(today, 4) : lastDays(today, 7)
  const labels = bucketLabels(range, spans)
  const period = range === '4w' ? 'the last 4 weeks' : 'the last 7 days'
  const all = range === 'all'

  return (
    <div className="screen">
      <h1>Stats</h1>

      <h2>This week</h2>
      <div className="week" aria-label="Reading days this week">
        {days.map((d, i) => (
          <div
            key={d}
            className={`day${dates.has(d) ? ' done' : ''}${d === today ? ' today' : ''}`}
            aria-label={`${DAY_LABELS[i]} ${dates.has(d) ? 'read' : 'not read'}`}
            data-testid="week-day"
          >
            {DAY_LABELS[i]}
            <div aria-hidden="true">{dates.has(d) ? '✓' : '·'}</div>
          </div>
        ))}
      </div>
      <div data-testid="goal-progress">
        {daysRead} of {goal} {goal === 1 ? 'day' : 'days'} {daysRead >= goal ? '— goal met 🎉' : ''}
      </div>
      <div className="progress" style={{ margin: '6px 0 10px' }} role="progressbar" aria-valuenow={Math.min(daysRead, goal)} aria-valuemin={0} aria-valuemax={goal} aria-label="Weekly goal progress">
        <div style={{ width: `${Math.min(1, daysRead / goal) * 100}%` }} />
      </div>
      <div className="field">
        <label htmlFor="goal">Weekly goal (reading days). Applies from this week onward.</label>
        <select
          id="goal"
          value={goal}
          onChange={(e) =>
            void updateSettings({
              goalHistory: setGoalFromWeek(settings.goalHistory, thisWeek, Number(e.target.value)),
            })
          }
        >
          {[1, 2, 3, 4, 5, 6, 7].map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
      </div>
      <p data-testid="goal-met-count">
        Goal met <strong>{fmt(metCount)}</strong> {metCount === 1 ? 'time' : 'times'}
      </p>

      <h2>Progress</h2>
      <div className="seg" role="group" aria-label="Stats period">
        {RANGES.map((r) => (
          <button key={r.id} aria-pressed={range === r.id} onClick={() => setRange(r.id)}>
            {r.label}
          </button>
        ))}
      </div>

      <h2>Totals</h2>
      <div className="card">
        <div>
          {all ? 'Texts read' : 'New texts read'}: <strong data-testid="total-texts">{fmt(totals.texts)}</strong>
        </div>
        <div>
          Word exposures: <strong data-testid="total-exposures">{fmt(totals.exposures)}</strong>
        </div>
        <div>
          {all ? 'Unique words read' : 'New words read'}: <strong data-testid="total-read">{fmt(totals.wordsRead)}</strong>
        </div>
        <div>
          {all ? 'Words learned' : 'New words learned'}: <strong data-testid="total-learned">{fmt(totals.wordsLearned)}</strong>
        </div>
        <div className="muted">Learned = read {threshold}+ times in finished texts.</div>
      </div>

      <h2>Words</h2>
      <div className="card">
        {all ? (
          replay.firstDate ? (
            <LineChart
              testId="words-chart"
              label={`Unique words read and learned over time: ${fmt(totals.wordsRead)} read, ${fmt(totals.wordsLearned)} learned`}
              points={wordSeries(replay, today).map((p) => ({ label: formatShortDate(p.date), values: [p.read, p.learned] }))}
              series={WORD_SERIES_ALL}
              tickStep={1000}
              minMax={6000}
              references={PROFICIENCY}
            />
          ) : (
            <p className="muted">Finish a text to see your words grow.</p>
          )
        ) : (
          <>
            <GroupedBarChart
              testId="words-chart"
              label={`New words read and learned in ${period}`}
              groups={wordBuckets(replay, spans).map((b, i) => ({ ...labels[i], values: [b.newRead, b.newLearned] }))}
              series={WORD_SERIES_NEW}
              empty="No new words in this period"
            />
            <div className="chart-totals" data-testid="words-period-totals">
              New words read: <strong>{fmt(totals.wordsRead)}</strong> · New words learned:{' '}
              <strong>{fmt(totals.wordsLearned)}</strong>
            </div>
          </>
        )}
      </div>

      <h2>Texts</h2>
      <div className="card">
        {all ? (
          replay.firstDate ? (
            <StackedAreaChart
              testId="texts-chart"
              label={`Texts read over time by HSK level: ${fmt(totals.texts)} in all`}
              points={textSeries(replay, levelOf, today).map((p) => ({
                label: formatShortDate(p.date),
                values: TEXT_LEVELS.map((l) => p.levels[l]),
              }))}
              series={LEVEL_SERIES}
            />
          ) : (
            <p className="muted">Finish a text to see it here.</p>
          )
        ) : (
          <>
            <GroupedBarChart
              testId="texts-chart"
              label={`New texts read in ${period}`}
              groups={textBuckets(replay, spans).map((b, i) => ({ ...labels[i], values: [b.count] }))}
              series={TEXT_SERIES_NEW}
              empty="No new texts in this period"
            />
            <div className="chart-totals" data-testid="texts-period-totals">
              New texts read: <strong>{fmt(totals.texts)}</strong>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
