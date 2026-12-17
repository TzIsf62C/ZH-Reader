import type { TextLevel } from './stats.ts'

export const SUPPORTED_SCHEMA_VERSION = 1

export type ScriptKind = 'simp' | 'trad' | 'mixed'
export type TokenSource = 'claude' | 'local'
export type HskLevel = string | null

/**
 * A sense the text uses that the dictionary lacks, on a dictionary token (大汉 named as a car
 * model). The token's def stays the dictionary gloss; this is a separate, labeled claim whose
 * basis quotes the text (kind sentence_context).
 */
export interface InContextSense {
  def: string
  basis: DefBasis
}

export interface Token extends DefProvenance {
  /** Text exactly as it appears in the source. */
  t: string
  /** Canonical simplified key (word tokens only). */
  k?: string
  py?: string
  def?: string
  src?: TokenSource
  /** True for punctuation, numbers, Latin text and whitespace (non-word tokens). */
  p?: boolean
  /** Dictionary tokens only: the sense this text uses, when no dictionary sense fits. */
  inContext?: InContextSense
}

export interface Sentence {
  id: string
  translation: string
  tokens: Token[]
}

export interface Paragraph {
  sentences: Sentence[]
}

/**
 * Where a word's definition comes from (schema-v1 addendum, written by the annotation skill).
 * Absent in API-mode and older files.
 */
export type DefSource = 'dictionary' | 'contextual' | 'glossary' | 'unknown'
export const DEF_SOURCES: readonly DefSource[] = ['dictionary', 'contextual', 'glossary', 'unknown']

/** The evidence for a contextual gloss. Known kinds: components, transparent_compound,
 * sentence_context, identified_referent. */
export interface DefBasis {
  kind: string
  note: string
}

/** The glossary row a glossary gloss came from: the file name and the row's URL or "derived". */
export interface GlossaryRef {
  file: string
  source: string
}

/**
 * Optional definition provenance, shared by word tokens, word entries and saved vocab. A word
 * token's provenance describes its own gloss (occurrences of one word can come from different
 * sources); the word entry's describes its def, and is the fallback for tokens without one.
 */
export interface DefProvenance {
  defSource?: DefSource
  /** Contextual entries only. */
  basis?: DefBasis
  /** Glossary entries only. */
  glossary?: GlossaryRef
}

export interface WordEntry extends DefProvenance {
  simp: string
  trad: string
  py: string
  /** The dictionary definition; "[definition unavailable]" for words missing from the dictionary. */
  def: string
  countInText: number
  hsk: HskLevel
}

/** What a quiz question tests (schema-v1 addendum, written by the annotation skill). */
export type QuizKind = 'main_idea' | 'inference' | 'vocabulary'

export interface QuizQuestion {
  kind: QuizKind
  /** The question stem, in the text's script. */
  q: string
  /** Four options, shown as A–D. */
  options: string[]
  /** Index of the correct option. */
  answer: number
}

/** A multiple-choice comprehension quiz on the whole text. Absent in API-mode and older files. */
export interface Quiz {
  /** The reader level the wording targets, e.g. HSK3. */
  level: string
  questions: QuizQuestion[]
}

export interface TextStats {
  wordCount: number
  uniqueWords: number
  hskCoverage: Record<string, number>
}

export interface TextFile {
  schemaVersion: number
  textId: string
  title: string
  script: ScriptKind
  createdAt: string
  stats: TextStats
  paragraphs: Paragraph[]
  words: Record<string, WordEntry>
  quiz?: Quiz
}

export interface TextMeta {
  textId: string
  title: string
  script: ScriptKind
  importedAt: number
  /** Character count of the text. */
  length: number
  wordCount: number
  hskCoverage: Record<string, number>
  /** Index of the first token on the page the reader left off at. */
  position: number
  tokenCount: number
  finishedCount: number
  /** Estimated HSK level: the quiz's reader level, or worked out from hskCoverage. */
  level: TextLevel
  /** User category tags, e.g. Articles or a book's title. */
  tags: string[]
}

export interface TextData {
  textId: string
  data: TextFile
}

export interface WordStat {
  key: string
  simp: string
  trad: string
  py: string
  def: string
  hsk: HskLevel
  timesRead: number
  firstRead: string
  lastRead: string
}

export interface VocabEntry extends DefProvenance {
  key: string
  simp: string
  trad: string
  py: string
  def: string
  hsk: HskLevel
  savedAt: number
  note: string
  /** Set when the app added the word because it was looked up often (ms since epoch). */
  autoAddedAt?: number
}

/** One press-and-hold lookup of a word. Kept forever; scoring dedupes by date. */
export interface LookupEvent {
  id?: number
  /** Canonical simplified key. */
  key: string
  textId: string
  /** Local calendar date, YYYY-MM-DD: the reading session the lookup belongs to. */
  date: string
  /** ms since epoch. */
  createdAt: number
  hsk: HskLevel
  /** The sentence the word was looked up in, as plain text. */
  sentence?: string
}

/** The last time a word was removed from vocab; earlier lookups no longer count toward auto-add. */
export interface VocabDismissal {
  key: string
  dismissedAt: number
}

export interface ReadingSession {
  id?: number
  textId: string
  /** Local calendar date, YYYY-MM-DD. */
  completedDate: string
  wordCount: number
  undone: boolean
  /** Snapshot of the counts added, so an undo is exact even if the text is gone. */
  counts: Record<string, number>
}

/** One completed quiz on a text. A quiz left partway is not saved. */
export interface QuizAttempt {
  id?: number
  textId: string
  /** When the last question was answered (ms since epoch). */
  takenAt: number
  /** Local calendar date, YYYY-MM-DD. */
  date: string
  score: number
  total: number
  /** The option index chosen for each question, in order. */
  answers: number[]
}

export interface GoalEntry {
  weekStart: string
  goalDays: number
}

export type ThemeName = 'light' | 'dark' | 'sepia'
export type FontChoice = 'sans' | 'serif' | 'kai'

export interface Settings {
  id: 'main'
  learnedThreshold: number
  goalHistory: GoalEntry[]
  theme: ThemeName
  fontSize: number
  lineSpacing: number
  fontChoice: FontChoice
  scriptDisplay: 'simp' | 'trad'
  lastExportAt: number | null
  exportReminderDays: number
  /** A word is auto-added to vocab once its lookup priority score reaches this. */
  priorityThreshold: number
  /** Days for a lookup's weight in the priority score to halve. */
  priorityHalfLifeDays: number
}
