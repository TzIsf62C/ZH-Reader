import { daysBetween, localDateString } from './dates.ts'
import type { HskLevel, LookupEvent } from './types.ts'

/** Tuning for lookup-based priority scoring. Threshold and half-life can be overridden in Settings. */
export const PRIORITY_CONFIG = {
  HALF_LIFE_DAYS: 180,
  CONTEXT_BONUS_STEP: 0.25,
  MAX_DISTINCT_TEXTS: 5,
  HIGH_VALUE_THRESHOLD: 2.5,
  HSK_WEIGHTS: {
    '1': 1.8,
    '2': 1.8,
    '3': 1.5,
    '4': 1.5,
    '5': 1.2,
    '6': 1.2,
    '7-9': 0.85,
    none: 0.5,
  } as Record<string, number>,
}

export type PriorityConfig = typeof PRIORITY_CONFIG

/** The default config with the user's threshold and half-life, when they are valid. */
export function priorityConfig(settings: {
  priorityThreshold?: number
  priorityHalfLifeDays?: number
}): PriorityConfig {
  const ok = (v: number | undefined): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0
  return {
    ...PRIORITY_CONFIG,
    HIGH_VALUE_THRESHOLD: ok(settings.priorityThreshold) ? settings.priorityThreshold : PRIORITY_CONFIG.HIGH_VALUE_THRESHOLD,
    HALF_LIFE_DAYS: ok(settings.priorityHalfLifeDays) ? settings.priorityHalfLifeDays : PRIORITY_CONFIG.HALF_LIFE_DAYS,
  }
}

export interface WordScore {
  priorityScore: number
  /** Distinct days (sessions) the word was looked up on. */
  lifetimeLookupCount: number
  /** Every hold, including repeats on the same day. */
  totalLookups: number
  distinctTexts: number
  isHighValue: boolean
}

export function hskWeight(hsk: HskLevel, config: PriorityConfig = PRIORITY_CONFIG): number {
  return config.HSK_WEIGHTS[hsk ?? 'none'] ?? config.HSK_WEIGHTS.none
}

/**
 * Priority = DecaySum × ContextBonus × HSKWeight. Each distinct day counts once, decayed by
 * its age in whole days relative to `now`'s local date.
 */
export function scoreWord(
  events: Pick<LookupEvent, 'date' | 'textId'>[],
  hsk: HskLevel,
  now: Date,
  config: PriorityConfig = PRIORITY_CONFIG,
): WordScore {
  const today = localDateString(now)
  const dates = new Set(events.map((e) => e.date))
  const texts = new Set(events.map((e) => e.textId))
  let decaySum = 0
  for (const date of dates) {
    const age = Math.max(0, daysBetween(date, today))
    decaySum += 2 ** -(age / config.HALF_LIFE_DAYS)
  }
  const contextBonus =
    texts.size === 0
      ? 1
      : 1 + config.CONTEXT_BONUS_STEP * (Math.min(texts.size, config.MAX_DISTINCT_TEXTS) - 1)
  const priorityScore = decaySum * contextBonus * hskWeight(hsk, config)
  return {
    priorityScore,
    lifetimeLookupCount: dates.size,
    totalLookups: events.length,
    distinctTexts: texts.size,
    isHighValue: priorityScore >= config.HIGH_VALUE_THRESHOLD,
  }
}

/** Scores every looked-up word; a word's HSK level is taken from its latest lookup. */
export function scoreAll(
  events: LookupEvent[],
  now: Date,
  config: PriorityConfig = PRIORITY_CONFIG,
): Map<string, WordScore> {
  const byKey = new Map<string, LookupEvent[]>()
  for (const e of events) {
    const list = byKey.get(e.key)
    if (list) list.push(e)
    else byKey.set(e.key, [e])
  }
  const out = new Map<string, WordScore>()
  for (const [key, list] of byKey) {
    const latest = list.reduce((a, b) => (b.createdAt > a.createdAt ? b : a))
    out.set(key, scoreWord(list, latest.hsk, now, config))
  }
  return out
}
