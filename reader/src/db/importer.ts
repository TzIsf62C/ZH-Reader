import { validateTextFile } from '../core/schema.ts'
import { textLevel } from '../core/stats.ts'
import { textLength, flatten } from '../core/tokens.ts'
import type { TextFile, TextMeta } from '../core/types.ts'
import { db, type ReaderDB } from './db.ts'

export type ImportStatus = 'imported' | 'replaced' | 'skipped' | 'error'

export interface ImportOutcome {
  fileName: string
  status: ImportStatus
  title?: string
  message?: string
}

export type DuplicateDecision = 'replace' | 'skip'

export function buildMeta(data: TextFile, previous?: TextMeta): TextMeta {
  return {
    textId: data.textId,
    title: data.title,
    script: data.script,
    importedAt: previous?.importedAt ?? Date.now(),
    length: textLength(data),
    wordCount: data.stats?.wordCount ?? 0,
    hskCoverage: data.stats?.hskCoverage ?? {},
    position: previous?.position ?? 0,
    tokenCount: flatten(data).tokens.length,
    finishedCount: previous?.finishedCount ?? 0,
    level: textLevel(data.quiz?.level, data.stats?.hskCoverage),
    tags: previous?.tags ?? [],
  }
}

/** Stores a validated text. Replacing keeps reading position and finish history. */
export async function storeText(
  data: TextFile,
  database: ReaderDB = db,
): Promise<'imported' | 'replaced'> {
  return database.transaction('rw', database.texts, database.textData, async () => {
    const previous = await database.texts.get(data.textId)
    await database.texts.put(buildMeta(data, previous))
    await database.textData.put({ textId: data.textId, data })
    return previous ? 'replaced' : 'imported'
  })
}

/** A texts-only export: the annotated texts, with no reading history or other user data. */
export const TEXTS_EXPORT_FORMAT = 'zh-reader-texts'
export const TEXTS_EXPORT_VERSION = 1

export interface TextsExport {
  format: typeof TEXTS_EXPORT_FORMAT
  version: number
  exportedAt: number
  texts: TextFile[]
}

export async function buildTextsExport(now: number = Date.now(), database: ReaderDB = db): Promise<TextsExport> {
  const rows = await database.textData.toArray()
  return { format: TEXTS_EXPORT_FORMAT, version: TEXTS_EXPORT_VERSION, exportedAt: now, texts: rows.map((r) => r.data) }
}

type Candidate = { fileName: string; raw: unknown } | ImportOutcome

/** One import file becomes one text, or every text in a texts export. */
function candidates(fileName: string, raw: unknown): Candidate[] {
  const r = raw as { format?: unknown; version?: unknown; texts?: unknown } | null
  if (r && typeof r === 'object' && r.format === TEXTS_EXPORT_FORMAT) {
    if (r.version !== TEXTS_EXPORT_VERSION || !Array.isArray(r.texts)) {
      return [{ fileName, status: 'error', message: 'Unsupported texts export.' }]
    }
    return r.texts.map((t, i) => ({ fileName: `${fileName} (text ${i + 1})`, raw: t }))
  }
  if (r && typeof r === 'object' && r.format === 'zh-reader-backup') {
    return [{ fileName, status: 'error', message: 'This is a full backup. Restore it from Settings.' }]
  }
  return [{ fileName, raw }]
}

export async function importTexts(
  files: { name: string; text: string }[],
  decide: (existing: TextMeta, incoming: TextFile) => Promise<DuplicateDecision>,
  database: ReaderDB = db,
): Promise<ImportOutcome[]> {
  const outcomes: ImportOutcome[] = []
  for (const file of files) {
    let raw: unknown
    try {
      raw = JSON.parse(file.text)
    } catch {
      outcomes.push({ fileName: file.name, status: 'error', message: 'Not valid JSON.' })
      continue
    }
    for (const c of candidates(file.name, raw)) {
      if ('status' in c) {
        outcomes.push(c)
        continue
      }
      const result = validateTextFile(c.raw)
      if (!result.ok) {
        outcomes.push({ fileName: c.fileName, status: 'error', message: result.error })
        continue
      }
      const data = result.data
      const existing = await database.texts.get(data.textId)
      if (existing && (await decide(existing, data)) === 'skip') {
        outcomes.push({ fileName: c.fileName, status: 'skipped', title: data.title })
        continue
      }
      const status = await storeText(data, database)
      outcomes.push({ fileName: c.fileName, status, title: data.title })
    }
  }
  return outcomes
}

export async function deleteText(textId: string, database: ReaderDB = db): Promise<void> {
  await database.transaction('rw', database.texts, database.textData, async () => {
    await database.texts.delete(textId)
    await database.textData.delete(textId)
  })
}
