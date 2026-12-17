import { sanitizeProvenance, validateTextFile } from '../core/schema.ts'
import { TEXT_LEVELS, textLevel } from '../core/stats.ts'
import type { TextData, TextMeta } from '../core/types.ts'
import { db, defaultSettings, type ReaderDB } from './db.ts'
import { quizAttemptOk } from './quiz.ts'

export const BACKUP_FORMAT = 'zh-reader-backup'
export const BACKUP_VERSION = 1

export interface Backup {
  format: typeof BACKUP_FORMAT
  backupVersion: number
  exportedAt: number
  tables: Record<string, unknown[]>
}

/** Builds a full backup; the settings snapshot carries the export time. */
export async function buildBackup(now: number = Date.now(), database: ReaderDB = db): Promise<Backup> {
  const [texts, textData, wordStats, vocab, readingSessions, quizAttempts, settings, lookups, vocabDismissals] = await Promise.all([
    database.texts.toArray(),
    database.textData.toArray(),
    database.wordStats.toArray(),
    database.vocab.toArray(),
    database.readingSessions.toArray(),
    database.quizAttempts.toArray(),
    database.settings.toArray(),
    database.lookups.toArray(),
    database.vocabDismissals.toArray(),
  ])
  const main = settings.find((s) => s.id === 'main') ?? defaultSettings()
  return {
    format: BACKUP_FORMAT,
    backupVersion: BACKUP_VERSION,
    exportedAt: now,
    tables: {
      texts,
      textData,
      wordStats,
      vocab,
      readingSessions,
      quizAttempts,
      settings: [{ ...main, lastExportAt: now }],
      lookups,
      vocabDismissals,
    },
  }
}

export async function markExported(now: number, database: ReaderDB = db): Promise<void> {
  const current = (await database.settings.get('main')) ?? defaultSettings()
  await database.settings.put({ ...current, lastExportAt: now })
}

export type BackupCheck = { ok: true; backup: Backup } | { ok: false; error: string }

export function checkBackup(raw: unknown): BackupCheck {
  const b = raw as Partial<Backup> | null
  if (b && typeof b === 'object' && (b as { format?: unknown }).format === 'zh-reader-texts') {
    return { ok: false, error: 'This is a texts export, not a backup. Import it from the Library.' }
  }
  if (!b || typeof b !== 'object' || b.format !== BACKUP_FORMAT) {
    return { ok: false, error: 'This file is not a ZH Reader backup.' }
  }
  if (b.backupVersion !== BACKUP_VERSION) {
    return { ok: false, error: `Unsupported backup version (${String(b.backupVersion)}).` }
  }
  const t = b.tables
  const required = ['texts', 'textData', 'wordStats', 'vocab', 'readingSessions', 'settings']
  if (!t || required.some((name) => !Array.isArray(t[name]))) {
    return { ok: false, error: 'The backup is missing data tables.' }
  }
  for (const row of t.textData as { data?: unknown }[]) {
    const res = validateTextFile(row?.data)
    if (!res.ok) return { ok: false, error: `The backup contains an invalid text: ${res.error}` }
  }
  // validateTextFile cleans each text's provenance in place; saved vocab carries provenance
  // too, so a hand-edited or newer backup cannot restore a bad source label or glossary URL.
  for (const row of t.vocab) {
    if (row && typeof row === 'object' && !Array.isArray(row)) {
      sanitizeProvenance(row as Record<string, unknown>)
    }
  }
  // Quiz attempts came after backup version 1 was defined: a backup without them restores
  // with none, and a malformed attempt is dropped rather than failing the restore.
  if (t.quizAttempts !== undefined && !Array.isArray(t.quizAttempts)) {
    return { ok: false, error: 'The backup has malformed quiz attempts.' }
  }
  t.quizAttempts = (t.quizAttempts ?? []).filter(quizAttemptOk)
  // Lookups and vocab removals came later still: optional, and malformed rows are dropped.
  for (const name of ['lookups', 'vocabDismissals'] as const) {
    if (t[name] !== undefined && !Array.isArray(t[name])) {
      return { ok: false, error: `The backup has malformed ${name === 'lookups' ? 'lookups' : 'vocab removals'}.` }
    }
  }
  t.lookups = (t.lookups ?? []).filter(lookupOk)
  t.vocabDismissals = (t.vocabDismissals ?? []).filter(dismissalOk)
  return { ok: true, backup: b as Backup }
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

function lookupOk(row: unknown): boolean {
  return (
    isObj(row) &&
    typeof row.key === 'string' &&
    row.key !== '' &&
    typeof row.textId === 'string' &&
    typeof row.date === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(row.date) &&
    isFiniteNum(row.createdAt) &&
    (row.hsk === null || typeof row.hsk === 'string') &&
    (row.sentence === undefined || typeof row.sentence === 'string')
  )
}

function dismissalOk(row: unknown): boolean {
  return isObj(row) && typeof row.key === 'string' && row.key !== '' && isFiniteNum(row.dismissedAt)
}

/** Backups made before tags and levels were stored get them filled in on restore. */
function withLevelsAndTags(texts: TextMeta[], textData: TextData[]): TextMeta[] {
  const quizLevels = new Map(textData.map((row) => [row.textId, row.data.quiz?.level]))
  return texts.map((m) => ({
    ...m,
    tags: Array.isArray(m.tags) ? m.tags.filter((x) => typeof x === 'string') : [],
    level: TEXT_LEVELS.includes(m.level) ? m.level : textLevel(quizLevels.get(m.textId), m.hskCoverage),
  }))
}

/** Replaces every table with the backup contents in a single transaction. */
export async function restoreBackup(backup: Backup, database: ReaderDB = db): Promise<void> {
  const t = backup.tables
  await database.transaction(
    'rw',
    [
      database.texts,
      database.textData,
      database.wordStats,
      database.vocab,
      database.readingSessions,
      database.quizAttempts,
      database.settings,
      database.lookups,
      database.vocabDismissals,
    ],
    async () => {
      await Promise.all([
        database.texts.clear(),
        database.textData.clear(),
        database.wordStats.clear(),
        database.vocab.clear(),
        database.readingSessions.clear(),
        database.quizAttempts.clear(),
        database.settings.clear(),
        database.lookups.clear(),
        database.vocabDismissals.clear(),
      ])
      await database.texts.bulkPut(withLevelsAndTags(t.texts as TextMeta[], t.textData as TextData[]))
      await database.textData.bulkPut(t.textData as never[])
      await database.wordStats.bulkPut(t.wordStats as never[])
      await database.vocab.bulkPut(t.vocab as never[])
      await database.readingSessions.bulkPut(t.readingSessions as never[])
      await database.quizAttempts.bulkPut((t.quizAttempts ?? []) as never[])
      await database.lookups.bulkPut((t.lookups ?? []) as never[])
      await database.vocabDismissals.bulkPut((t.vocabDismissals ?? []) as never[])
      const settings = (t.settings as { id?: string }[])[0] ?? {}
      await database.settings.put({ ...defaultSettings(), ...settings, id: 'main' })
    },
  )
}

export function backupReminderDue(
  lastExportAt: number | null,
  reminderDays: number,
  now: number = Date.now(),
): boolean {
  if (reminderDays <= 0) return false
  if (lastExportAt === null) return true
  return now - lastExportAt >= reminderDays * 86_400_000
}
