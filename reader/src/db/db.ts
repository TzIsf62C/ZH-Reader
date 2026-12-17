import Dexie, { type EntityTable } from 'dexie'
import { textLevel } from '../core/stats.ts'
import { PRIORITY_CONFIG } from '../core/priority.ts'
import type {
  LookupEvent,
  QuizAttempt,
  ReadingSession,
  Settings,
  TextData,
  TextMeta,
  VocabDismissal,
  VocabEntry,
  WordStat,
} from '../core/types.ts'

export type ReaderDB = Dexie & {
  texts: EntityTable<TextMeta, 'textId'>
  textData: EntityTable<TextData, 'textId'>
  wordStats: EntityTable<WordStat, 'key'>
  vocab: EntityTable<VocabEntry, 'key'>
  readingSessions: EntityTable<ReadingSession, 'id'>
  quizAttempts: EntityTable<QuizAttempt, 'id'>
  settings: EntityTable<Settings, 'id'>
  lookups: EntityTable<LookupEvent, 'id'>
  vocabDismissals: EntityTable<VocabDismissal, 'key'>
}

export function createDb(name = 'zh-reader'): ReaderDB {
  const db = new Dexie(name) as ReaderDB
  db.version(1).stores({
    texts: 'textId, importedAt',
    textData: 'textId',
    wordStats: 'key, timesRead',
    vocab: 'key, savedAt',
    readingSessions: '++id, textId, completedDate',
    settings: 'id',
  })
  // Version 2 adds quiz attempts; existing tables are unchanged.
  db.version(2).stores({
    quizAttempts: '++id, textId, takenAt',
  })
  // Version 3 stores each text's estimated HSK level and user tags on its metadata.
  db.version(3)
    .stores({})
    .upgrade(async (tx) => {
      const quizLevels = new Map<string, string | undefined>()
      await tx
        .table('textData')
        .each((row: TextData) => quizLevels.set(row.textId, row.data.quiz?.level))
      await tx
        .table('texts')
        .toCollection()
        .modify((meta: TextMeta) => {
          meta.tags ??= []
          meta.level ??= textLevel(quizLevels.get(meta.textId), meta.hskCoverage)
        })
    })
  // Version 4 records word lookups (never deleted) and vocab removals, for auto-add.
  db.version(4).stores({
    lookups: '++id, key, date, textId',
    vocabDismissals: 'key',
  })
  return db
}

export function defaultSettings(): Settings {
  return {
    id: 'main',
    learnedThreshold: 10,
    // The initial goal covers every week up to and including the current one.
    goalHistory: [{ weekStart: '1970-01-05', goalDays: 3 }],
    theme: 'light',
    fontSize: 24,
    lineSpacing: 1.8,
    fontChoice: 'sans',
    scriptDisplay: 'simp',
    lastExportAt: null,
    exportReminderDays: 14,
    priorityThreshold: PRIORITY_CONFIG.HIGH_VALUE_THRESHOLD,
    priorityHalfLifeDays: PRIORITY_CONFIG.HALF_LIFE_DAYS,
  }
}

export const db: ReaderDB = createDb()

export const TEXT_TABLES = [
  'texts',
  'textData',
  'wordStats',
  'vocab',
  'readingSessions',
  'quizAttempts',
  'settings',
  'lookups',
  'vocabDismissals',
] as const

/** Read-only (safe inside live queries); missing values fall back to defaults. */
export async function getSettings(database: ReaderDB = db): Promise<Settings> {
  const existing = await database.settings.get('main')
  return { ...defaultSettings(), ...existing }
}

export async function updateSettings(patch: Partial<Settings>, database: ReaderDB = db): Promise<Settings> {
  const next = { ...(await getSettings(database)), ...patch, id: 'main' as const }
  await database.settings.put(next)
  return next
}
