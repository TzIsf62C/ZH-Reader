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
  textLevelCounts,
  textSeries,
  weeklyHistory,
  wordBuckets,
  wordSeries,
  type DateSpan,
  type StatsRange,
  type TextLevel,
} from '../core/stats.ts'
import { db, updateSettings } from '../db/db.ts'
import { BarChart, LineChart, StackedAreaChart, type BarGroup, type Series } from './charts.tsx'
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

const WORD_SERIES: Series[] = [
  { name: 'New words', color: 'var(--series-1)' },
  { name: 'Learned words', color: 'var(--series-2)' },
]

type ProgressTab = 'texts' | 'words'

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

function Swatch({ color }: { color: string }) {
  return <span aria-hidden="true" className="chart-key-box" style={{ background: color }} />
}

export default function Stats() {
  const settings = useSettings()
  const sessions = useLiveQuery(() => db.readingSessions.toArray(), [])
  const levels = useLiveQuery(() => loadTextLevels(), [])
  const [tab, setTab] = useState<ProgressTab>('texts')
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
  const span = rangeSpan(range, today)
  const totals = rangeTotals(replay, span)
  const levelOf = (id: string): TextLevel => levels?.get(id) ?? 'unknown'
  const levelTotals = textLevelCounts(replay, levelOf, span)
  const spans = range === '4w' ? lastWeeks(today, 4) : lastDays(today, 7)
  const labels = bucketLabels(range, spans)
  const period = range === 'all' ? 'all time' : range === '4w' ? 'the last 4 weeks' : 'the last 7 days'
  const all = range === 'all'
  const noReading = !replay.firstDate

  const textsChart = all ? (
    noReading ? (
      <p className="muted chart-empty-note">Finish a text to see it here.</p>
    ) : (
      <StackedAreaChart
        testId="texts-chart"
        label={`Texts read over time by HSK level: ${fmt(totals.texts)} in all`}
        points={textSeries(replay, levelOf, today).map((p) => ({
          label: formatShortDate(p.date),
          values: TEXT_LEVELS.map((l) => p.levels[l]),
        }))}
        series={LEVEL_SERIES}
      />
    )
  ) : (
    <BarChart
      testId="texts-chart"
      stacked
      label={`New texts read in ${period}, by HSK level`}
      groups={textBuckets(replay, levelOf, spans).map((b, i) => ({
        ...labels[i],
        values: TEXT_LEVELS.map((l) => b.levels[l]),
      }))}
      series={LEVEL_SERIES}
      empty="No new texts in this period"
    />
  )

  const wordsChart = all ? (
    noReading ? (
      <p className="muted chart-empty-note">Finish a text to see your words grow.</p>
    ) : (
      <LineChart
        testId="words-chart"
        label={`New and learned words over time: ${fmt(totals.newWords)} new, ${fmt(totals.learnedWords)} learned`}
        points={wordSeries(replay, today).map((p) => ({ label: formatShortDate(p.date), values: [p.newWords, p.learned] }))}
        series={WORD_SERIES}
        tickStep={1000}
        minMax={6000}
        references={PROFICIENCY}
      />
    )
  ) : (
    <BarChart
      testId="words-chart"
      label={`New and learned words in ${period}`}
      groups={wordBuckets(replay, spans).map((b, i) => ({ ...labels[i], values: [b.newWords, b.learnedWords] }))}
      series={WORD_SERIES}
      empty="No new words in this period"
    />
  )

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
      <div className="goal-row">
        <span data-testid="goal-progress">
          {daysRead} of {goal} {goal === 1 ? 'day' : 'days'} {daysRead >= goal ? '— goal met 🎉' : ''}
        </span>
        <span className="spacer" />
        <label htmlFor="goal" title="Applies from this week onward">
          Weekly goal
        </label>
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
      <div className="progress" role="progressbar" aria-valuenow={Math.min(daysRead, goal)} aria-valuemin={0} aria-valuemax={goal} aria-label="Weekly goal progress">
        <div style={{ width: `${Math.min(1, daysRead / goal) * 100}%` }} />
      </div>
      <p className="goal-met" data-testid="goal-met-count">
        Goal met <strong>{fmt(metCount)}</strong> {metCount === 1 ? 'time' : 'times'}
      </p>

      <h2>Reading Progress</h2>
      <div className="tabs" role="tablist" aria-label="Reading progress">
        {(['texts', 'words'] as const).map((t) => (
          <button
            key={t}
            role="tab"
            id={`tab-${t}`}
            aria-selected={tab === t}
            aria-controls="progress-panel"
            onClick={() => setTab(t)}
          >
            {t === 'texts' ? 'Texts' : 'Words'}
          </button>
        ))}
      </div>
      <div className="card progress-panel" role="tabpanel" id="progress-panel" aria-labelledby={`tab-${tab}`}>
        {tab === 'texts' ? textsChart : wordsChart}

        <div className="seg range-seg" role="group" aria-label="Period">
          {RANGES.map((r) => (
            <button key={r.id} aria-pressed={range === r.id} onClick={() => setRange(r.id)}>
              {r.label}
            </button>
          ))}
        </div>

        {tab === 'texts' ? (
          <table className="level-totals" data-testid="texts-totals">
            <caption className="sr-only">Texts read in {period} by HSK level</caption>
            <tbody>
              {TEXT_LEVELS.filter((l) => levelTotals[l] > 0).map((l) => {
                const i = TEXT_LEVELS.indexOf(l)
                return (
                  <tr key={l}>
                    <td>
                      <Swatch color={LEVEL_SERIES[i].color} />
                    </td>
                    <th scope="row">{LEVEL_SERIES[i].name}</th>
                    <td data-testid={`texts-level-${l}`}>{fmt(levelTotals[l])}</td>
                  </tr>
                )
              })}
              <tr className="total">
                <td />
                <th scope="row">{all ? 'Total' : 'New texts'}</th>
                <td data-testid="total-texts">{fmt(totals.texts)}</td>
              </tr>
            </tbody>
          </table>
        ) : (
          <div className="word-totals" data-testid="words-totals">
            {[
              { s: WORD_SERIES[0], n: totals.newWords, note: `Read less than ${threshold} times`, id: 'total-new' },
              { s: WORD_SERIES[1], n: totals.learnedWords, note: `Read ${threshold} times or more`, id: 'total-learned' },
            ].map((c) => (
              <div key={c.id}>
                <div className="word-totals-head">
                  <Swatch color={c.s.color} /> {c.s.name}
                </div>
                <div className="word-totals-value" data-testid={c.id}>
                  {fmt(c.n)}
                </div>
                <div className="muted">{c.note}</div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
