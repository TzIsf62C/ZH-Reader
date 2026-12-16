import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from 'react'

/*
 * Small hand-drawn SVG charts for the Stats page. Marks use the theme's --series-N colors;
 * all text uses the text tokens (--text, --muted). The Stats page puts a colour-keyed totals
 * table under each chart as its legend; tapping or hovering a chart reads out its values.
 */

const HEIGHT = 190
const M = { top: 14, right: 14, bottom: 26, left: 46 }

const fmt = (n: number) => n.toLocaleString()

export interface Series {
  name: string
  color: string
}

/** Tracks the rendered width of the chart box so text stays at its real size. */
function useWidth(): [RefObject<HTMLDivElement | null>, number] {
  const ref = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(320)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const update = () => setWidth(Math.max(240, el.clientWidth))
    update()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return [ref, width]
}

/** A clean tick step near max / target (1, 2, 5 × 10^n, never below 1). */
function niceStep(max: number, target = 4): number {
  const raw = Math.max(1, max / target)
  const pow = 10 ** Math.floor(Math.log10(raw))
  for (const m of [1, 2, 5, 10]) if (m * pow >= raw) return m * pow
  return 10 * pow
}

interface Readout {
  x: number
  title: string
  rows: { name: string; color: string; value: string }[]
}

function Tooltip({ readout, width }: { readout: Readout | null; width: number }) {
  if (!readout) return null
  const left = Math.min(Math.max(readout.x - 70, 0), width - 150)
  return (
    <div className="chart-tooltip" style={{ left }} role="status">
      <div className="muted">{readout.title}</div>
      {readout.rows.map((r) => (
        <div key={r.name} className="chart-tooltip-row">
          <span aria-hidden="true" className="chart-key-line" style={{ background: r.color }} />
          <strong>{r.value}</strong> <span className="muted">{r.name}</span>
        </div>
      ))}
    </div>
  )
}

function YAxis({
  max,
  step,
  labelEvery,
  width,
  y,
}: {
  max: number
  step: number
  labelEvery: number
  width: number
  y: (v: number) => number
}) {
  const ticks: number[] = []
  for (let v = 0; v <= max + 1e-9; v += step) ticks.push(v)
  return (
    <g>
      {ticks.map((v, i) => (
        <g key={v}>
          <line x1={M.left} x2={width - M.right} y1={y(v)} y2={y(v)} className="chart-grid" />
          {i % labelEvery === 0 && (
            <text x={M.left - 6} y={y(v)} dy="0.32em" textAnchor="end" className="chart-axis">
              {fmt(v)}
            </text>
          )}
        </g>
      ))}
    </g>
  )
}

/** Shared crosshair handling for charts with one X position per data point. */
function useCrosshair(count: number, xAt: (i: number) => number) {
  const [index, setIndex] = useState<number | null>(null)
  const pick = (e: PointerEvent<SVGRectElement>) => {
    const box = e.currentTarget.getBoundingClientRect()
    const px = e.clientX - box.left + M.left
    let best = 0
    for (let i = 1; i < count; i++) if (Math.abs(xAt(i) - px) < Math.abs(xAt(best) - px)) best = i
    setIndex(best)
  }
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowLeft') setIndex((i) => Math.max(0, (i ?? count) - 1))
    else if (e.key === 'ArrowRight') setIndex((i) => Math.min(count - 1, (i ?? -1) + 1))
    else if (e.key === 'Escape') setIndex(null)
  }
  return { index, pick, onKey, clear: () => setIndex(null) }
}

export interface ReferenceLine {
  value: number
  label: string
}

export interface LinePoint {
  label: string
  values: number[]
}

/**
 * Running totals over time. Y ticks every `tickStep` from 0 to at least `minMax`, growing in
 * whole steps past it; reference lines are dashed and named with their value.
 */
export function LineChart({
  points,
  series,
  tickStep,
  minMax,
  references = [],
  label,
  testId,
}: {
  points: LinePoint[]
  series: Series[]
  tickStep: number
  minMax: number
  references?: ReferenceLine[]
  label: string
  testId: string
}) {
  const [ref, width] = useWidth()
  const top = Math.max(0, ...points.flatMap((p) => p.values))
  const max = Math.max(minMax, Math.ceil(top / tickStep) * tickStep)
  const plotH = HEIGHT - M.top - M.bottom
  const plotW = width - M.left - M.right
  const y = (v: number) => M.top + plotH - (v / max) * plotH
  const x = (i: number) => (points.length <= 1 ? M.left + plotW / 2 : M.left + (i / (points.length - 1)) * plotW)
  const spacing = (plotH * tickStep) / max
  const labelEvery = [1, 2, 5, 10, 20, 50].find((k) => spacing * k >= 16) ?? 100
  const cross = useCrosshair(points.length, x)
  const last = points[points.length - 1]

  const path = (s: number) => points.map((p, i) => `${i ? 'L' : 'M'}${x(i)},${y(p.values[s])}`).join('')
  const readout: Readout | null =
    cross.index === null
      ? null
      : {
          x: x(cross.index),
          title: points[cross.index].label,
          rows: series.map((s, j) => ({ name: s.name, color: s.color, value: fmt(points[cross.index!].values[j]) })),
        }

  return (
    <div className="chart" data-testid={testId}>
      <div className="chart-box" ref={ref}>
        <svg width={width} height={HEIGHT} role="img" aria-label={label}>
          <YAxis max={max} step={tickStep} labelEvery={labelEvery} width={width} y={y} />
          {references
            .filter((r) => r.value <= max)
            .map((r) => (
              <g key={r.label} data-testid="chart-reference">
                <line x1={M.left} x2={width - M.right} y1={y(r.value)} y2={y(r.value)} className="chart-ref" />
                <text x={M.left + 4} y={y(r.value) - 4} className="chart-ref-label">
                  {r.label} · {fmt(r.value)}
                </text>
              </g>
            ))}
          {series.map((s, j) => (
            <path key={s.name} d={path(j)} fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
          ))}
          {last &&
            series.map((s, j) => (
              <circle key={s.name} cx={x(points.length - 1)} cy={y(last.values[j])} r={4} fill={s.color} className="chart-dot" />
            ))}
          {points.length > 0 && (
            <>
              <text x={M.left} y={HEIGHT - 8} className="chart-axis">
                {points[0].label}
              </text>
              {points.length > 1 && (
                <text x={width - M.right} y={HEIGHT - 8} textAnchor="end" className="chart-axis">
                  {last.label}
                </text>
              )}
            </>
          )}
          {cross.index !== null && (
            <line x1={x(cross.index)} x2={x(cross.index)} y1={M.top} y2={M.top + plotH} className="chart-crosshair" />
          )}
          <rect
            x={M.left}
            y={M.top}
            width={plotW}
            height={plotH}
            fill="transparent"
            tabIndex={0}
            aria-label={`${label}. Use the arrow keys to read values.`}
            onPointerMove={cross.pick}
            onPointerDown={cross.pick}
            onPointerLeave={cross.clear}
            onKeyDown={cross.onKey}
            onBlur={cross.clear}
          />
        </svg>
        <Tooltip readout={readout} width={width} />
      </div>
    </div>
  )
}

/**
 * Running totals split into bands stacked bottom-up in series order. Bands at zero
 * throughout are not drawn; colors stay with their band.
 */
export function StackedAreaChart({
  points,
  series,
  label,
  testId,
}: {
  points: LinePoint[]
  series: Series[]
  label: string
  testId: string
}) {
  const [ref, width] = useWidth()
  const totals = points.map((p) => p.values.reduce((a, b) => a + b, 0))
  const top = Math.max(0, ...totals)
  const step = niceStep(top)
  const max = Math.max(step, Math.ceil(top / step) * step)
  const plotH = HEIGHT - M.top - M.bottom
  const plotW = width - M.left - M.right
  const y = (v: number) => M.top + plotH - (v / max) * plotH
  const x = (i: number) => (points.length <= 1 ? M.left + plotW / 2 : M.left + (i / (points.length - 1)) * plotW)
  const cross = useCrosshair(points.length, x)
  const last = points[points.length - 1]
  const used = series.map((_, j) => points.some((p) => p.values[j] > 0))

  // A single day still draws as a thin band rather than vanishing.
  const xs = points.length <= 1 ? [M.left + plotW / 2 - 6, M.left + plotW / 2 + 6] : points.map((_, i) => x(i))
  const pts = points.length <= 1 ? [points[0], points[0]] : points
  const cum = (p: LinePoint, j: number) => p.values.slice(0, j + 1).reduce((a, b) => a + b, 0)
  const band = (j: number) => {
    const upper = pts.map((p, i) => `${i ? 'L' : 'M'}${xs[i]},${y(cum(p, j))}`).join('')
    const lower = pts
      .map((p, i) => [xs[i], y(cum(p, j) - p.values[j])] as const)
      .reverse()
      .map(([px, py]) => `L${px},${py}`)
      .join('')
    return `${upper}${lower}Z`
  }

  const readout: Readout | null =
    cross.index === null
      ? null
      : {
          x: x(cross.index),
          title: `${points[cross.index].label} · ${fmt(totals[cross.index])} total`,
          rows: series
            .map((s, j) => ({ name: s.name, color: s.color, value: fmt(points[cross.index!].values[j]), used: used[j] }))
            .filter((r) => r.used)
            .reverse(),
        }

  return (
    <div className="chart" data-testid={testId}>
      <div className="chart-box" ref={ref}>
        <svg width={width} height={HEIGHT} role="img" aria-label={label}>
          <YAxis max={max} step={step} labelEvery={1} width={width} y={y} />
          {points.length > 0 &&
            series.map((s, j) =>
              used[j] ? <path key={s.name} d={band(j)} fill={s.color} className="chart-band" /> : null,
            )}
          {points.length > 0 && (
            <>
              <text x={M.left} y={HEIGHT - 8} className="chart-axis">
                {points[0].label}
              </text>
              {points.length > 1 && (
                <text x={width - M.right} y={HEIGHT - 8} textAnchor="end" className="chart-axis">
                  {last.label}
                </text>
              )}
            </>
          )}
          {cross.index !== null && (
            <line x1={x(cross.index)} x2={x(cross.index)} y1={M.top} y2={M.top + plotH} className="chart-crosshair" />
          )}
          <rect
            x={M.left}
            y={M.top}
            width={plotW}
            height={plotH}
            fill="transparent"
            tabIndex={0}
            aria-label={`${label}. Use the arrow keys to read values.`}
            onPointerMove={cross.pick}
            onPointerDown={cross.pick}
            onPointerLeave={cross.clear}
            onKeyDown={cross.onKey}
            onBlur={cross.clear}
          />
        </svg>
        <Tooltip readout={readout} width={width} />
      </div>
    </div>
  )
}

export interface BarGroup {
  label: string
  /** Longer name for the readout and table, e.g. "Week of Dec 14". */
  title: string
  values: number[]
}

/**
 * One group per period, all from one zero baseline. Side by side: a bar per series.
 * Stacked: one bar per period, segments bottom-up in series order with a 2px surface gap.
 */
export function BarChart({
  groups,
  series,
  stacked = false,
  label,
  testId,
  empty,
}: {
  groups: BarGroup[]
  series: Series[]
  stacked?: boolean
  label: string
  testId: string
  empty: ReactNode
}) {
  const [ref, width] = useWidth()
  const [active, setActive] = useState<number | null>(null)
  const sum = (g: BarGroup) => g.values.reduce((a, b) => a + b, 0)
  const top = Math.max(0, ...groups.flatMap((g) => (stacked ? [sum(g)] : g.values)))
  const step = niceStep(top)
  const max = Math.max(step, Math.ceil(top / step) * step)
  const plotH = HEIGHT - M.top - M.bottom
  const plotW = width - M.left - M.right
  const base = M.top + plotH
  const y = (v: number) => base - (v / max) * plotH
  const slot = plotW / groups.length
  const gap = 2
  const bars = stacked ? 1 : series.length
  const barW = Math.min(24, (slot * 0.7 - gap * (bars - 1)) / bars)
  const groupW = barW * bars + gap * (bars - 1)

  // A segment from y0 down to y1; the data end (top of the bar) gets 4px rounded corners.
  const rect = (bx: number, yTop: number, yBottom: number, rounded: boolean) => {
    const h = yBottom - yTop
    if (h <= 0) return ''
    const r = rounded ? Math.min(4, h, barW / 2) : 0
    return `M${bx},${yBottom}V${yTop + r}Q${bx},${yTop} ${bx + r},${yTop}H${bx + barW - r}Q${bx + barW},${yTop} ${bx + barW},${yTop + r}V${yBottom}Z`
  }

  const marks = (g: BarGroup, gx: number) => {
    if (!stacked) return g.values.map((v, j) => ({ j, d: rect(gx + j * (barW + gap), y(v), base, true) }))
    const topIndex = g.values.findLastIndex((v) => v > 0)
    let below = 0
    return g.values.map((v, j) => {
      const yBottom = j === g.values.findIndex((u) => u > 0) ? y(below) : y(below) - gap
      below += v
      return { j, d: v > 0 ? rect(gx, y(below), yBottom, j === topIndex) : '' }
    })
  }

  const readout: Readout | null =
    active === null
      ? null
      : {
          x: M.left + slot * (active + 0.5),
          title: stacked ? `${groups[active].title} · ${fmt(sum(groups[active]))} total` : groups[active].title,
          rows: series
            .map((s, j) => ({ name: s.name, color: s.color, value: fmt(groups[active].values[j]), v: groups[active].values[j] }))
            .filter((r) => !stacked || r.v > 0)
            .reverse(),
        }

  return (
    <div className="chart" data-testid={testId}>
      <div className="chart-box" ref={ref}>
        <svg width={width} height={HEIGHT} role="img" aria-label={label}>
          <YAxis max={max} step={step} labelEvery={1} width={width} y={y} />
          {groups.map((g, i) => {
            const gx = M.left + slot * i + (slot - groupW) / 2
            return (
              <g key={i} className={active === i ? 'chart-group active' : 'chart-group'}>
                {marks(g, gx).map((m) =>
                  m.d ? <path key={m.j} d={m.d} fill={series[m.j].color} data-testid="chart-bar" /> : null,
                )}
                <text x={M.left + slot * (i + 0.5)} y={HEIGHT - 8} textAnchor="middle" className="chart-axis">
                  {g.label}
                </text>
                <rect
                  x={M.left + slot * i}
                  y={M.top}
                  width={slot}
                  height={plotH + M.bottom}
                  fill="transparent"
                  tabIndex={0}
                  aria-label={`${g.title}: ${series
                    .map((s, j) => [s.name, g.values[j]] as const)
                    .filter(([, v]) => !stacked || v > 0)
                    .map(([n, v]) => `${fmt(v)} ${n}`)
                    .join(', ') || 'none'}`}
                  onPointerEnter={() => setActive(i)}
                  onPointerDown={() => setActive(i)}
                  onPointerLeave={() => setActive(null)}
                  onFocus={() => setActive(i)}
                  onBlur={() => setActive(null)}
                />
              </g>
            )
          })}
          {top === 0 && (
            <text x={M.left + plotW / 2} y={M.top + plotH / 2} textAnchor="middle" className="chart-empty">
              {empty}
            </text>
          )}
        </svg>
        <Tooltip readout={readout} width={width} />
      </div>
    </div>
  )
}
