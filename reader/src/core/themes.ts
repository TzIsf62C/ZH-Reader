import type { FontChoice, ThemeName } from './types.ts'

export interface ThemeColors {
  bg: string
  text: string
  muted: string
  panel: string
  border: string
  sentenceHighlight: string
  wordHold: string
  accent: string
  accentText: string
  /** Pinyin tone colors (Pleco's hues, lightness adjusted for 4.5:1 on bg and panel). */
  tone1: string
  tone2: string
  tone3: string
  tone4: string
  /** Chart series colors in fixed order (validated for colour-blind separation on bg and panel). */
  series: string[]
  /** Chart color for data with no category, e.g. texts of unknown level. */
  seriesNeutral: string
  /** Library read-status circles: grey ring for unread; green disc with a grey check for read. */
  statusUnread: string
  statusRead: string
  statusCheck: string
}

const SERIES_LIGHT = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2']
const SERIES_DARK = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef']

export const THEMES: Record<ThemeName, ThemeColors> = {
  light: {
    bg: '#fffdf8',
    text: '#1c1c1e',
    muted: '#5c5c60',
    panel: '#f3efe6',
    border: '#d9d3c4',
    sentenceHighlight: '#fff0a6',
    wordHold: '#ffd84d',
    accent: '#1f4e8c',
    accentText: '#ffffff',
    tone1: '#c2393a',
    tone2: '#467735',
    tone3: '#4a48ee',
    tone4: '#8c46d0',
    series: SERIES_LIGHT,
    seriesNeutral: '#a3a3a3',
    statusUnread: '#9a9a9a',
    statusRead: '#2f9e52',
    statusCheck: '#e6e6e6',
  },
  dark: {
    bg: '#000000',
    text: '#f2f2f2',
    muted: '#a8a8ad',
    panel: '#141416',
    border: '#2c2c2e',
    sentenceHighlight: '#3a3a3c',
    wordHold: '#5c5c60',
    accent: '#7cb2ff',
    accentText: '#000000',
    tone1: '#cf5c5d',
    tone2: '#82be6d',
    tone3: '#7170f2',
    tone4: '#9f64d8',
    series: SERIES_DARK,
    seriesNeutral: '#6b6b6b',
    statusUnread: '#6b6b6b',
    statusRead: '#2a8f4a',
    statusCheck: '#d6d6d6',
  },
  sepia: {
    bg: '#f4ecd8',
    text: '#3b2f1e',
    muted: '#6b5a40',
    panel: '#eadfc5',
    border: '#d2c4a2',
    sentenceHighlight: '#e6d3a3',
    wordHold: '#d4b06a',
    accent: '#7a4b12',
    accentText: '#ffffff',
    tone1: '#b23435',
    tone2: '#406c30',
    tone3: '#4846ee',
    tone4: '#8337cd',
    series: SERIES_LIGHT,
    seriesNeutral: '#a3967c',
    statusUnread: '#a3967c',
    statusRead: '#3f8f4e',
    statusCheck: '#e8e3d6',
  },
}

export const FONT_STACKS: Record<FontChoice, string> = {
  sans: '"PingFang SC", "PingFang TC", "Noto Sans CJK SC", "Noto Sans SC", "Microsoft YaHei", sans-serif',
  serif: '"Songti SC", "Songti TC", "Noto Serif CJK SC", "Noto Serif SC", "Source Han Serif SC", serif',
  kai: '"Kaiti SC", "Kaiti TC", "STKaiti", "KaiTi", serif',
}

function channel(v: number): number {
  const c = v / 255
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

export function luminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16)
  return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255)
}

export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

export function themeCssVars(theme: ThemeName): Record<string, string> {
  const c = THEMES[theme]
  return {
    '--bg': c.bg,
    '--text': c.text,
    '--muted': c.muted,
    '--panel': c.panel,
    '--border': c.border,
    '--sentence-highlight': c.sentenceHighlight,
    '--word-hold': c.wordHold,
    '--accent': c.accent,
    '--accent-text': c.accentText,
    '--tone1': c.tone1,
    '--tone2': c.tone2,
    '--tone3': c.tone3,
    '--tone4': c.tone4,
    ...Object.fromEntries(c.series.map((color, i) => [`--series-${i + 1}`, color])),
    '--series-neutral': c.seriesNeutral,
    '--status-unread': c.statusUnread,
    '--status-read': c.statusRead,
    '--status-check': c.statusCheck,
  }
}
