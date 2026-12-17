import type { WordScore } from '../core/priority.ts'
import { describeDefinition, vocabProvenance } from '../core/definition.ts'
import type { DefProvenance, HskLevel, Token, VocabEntry, WordEntry } from '../core/types.ts'
import { db, type ReaderDB } from './db.ts'

export interface VocabSource {
  key: string
  entry: WordEntry
  /** Contextual pinyin/gloss from the tapped token, preferred when present. */
  py?: string
  def?: string
  /** Where the saved definition came from, as shown in the word panel. */
  provenance?: DefProvenance
}

/** What to save for a held token: the gloss and provenance the word panel shows. */
export function vocabSourceFor(key: string, token: Token, entry: WordEntry): VocabSource {
  const view = describeDefinition(token, entry)
  return {
    key,
    entry,
    py: token.py,
    def: view.def ?? undefined,
    provenance: vocabProvenance(view, token, entry),
  }
}

export async function addVocab(
  src: VocabSource,
  database: ReaderDB = db,
  opts: { autoAddedAt?: number } = {},
): Promise<void> {
  const existing = await database.vocab.get(src.key)
  if (existing) return
  const entry: VocabEntry = {
    key: src.key,
    simp: src.entry.simp,
    trad: src.entry.trad,
    py: src.py ?? src.entry.py,
    def: src.def ?? src.entry.def,
    ...src.provenance,
    hsk: src.entry.hsk as HskLevel,
    savedAt: opts.autoAddedAt ?? Date.now(),
    note: '',
    ...(opts.autoAddedAt !== undefined && { autoAddedAt: opts.autoAddedAt }),
  }
  await database.vocab.put(entry)
}

/**
 * Removing a vocab entry never touches read counts or lookups. It records the removal, so
 * only lookups made afterwards can auto-add the word again.
 */
export async function removeVocab(key: string, database: ReaderDB = db, now: number = Date.now()): Promise<void> {
  await database.transaction('rw', [database.vocab, database.vocabDismissals], async () => {
    await database.vocab.delete(key)
    await database.vocabDismissals.put({ key, dismissedAt: now })
  })
}

export async function setVocabNote(key: string, note: string, database: ReaderDB = db): Promise<void> {
  await database.vocab.update(key, { note })
}

export type HskFilter = 'all' | 'none' | string
export type StatusFilter = 'all' | 'new' | 'learned' | 'priority'
export type VocabSort = 'date' | 'reads' | 'alpha' | 'priority'

export function hskSortValue(h: HskLevel): number {
  if (h === null) return 99
  return h === '7-9' ? 7 : Number(h)
}

export function filterAndSortVocab(
  entries: VocabEntry[],
  reads: Map<string, number>,
  opts: {
    hsk: HskFilter
    status: StatusFilter
    sort: VocabSort
    threshold: number
    script: 'simp' | 'trad'
  },
  scores: Map<string, WordScore> = new Map(),
): VocabEntry[] {
  const score = (e: VocabEntry) => scores.get(e.key)?.priorityScore ?? 0
  const out = entries.filter((e) => {
    if (opts.hsk === 'none' && e.hsk !== null) return false
    if (opts.hsk !== 'all' && opts.hsk !== 'none' && e.hsk !== opts.hsk) return false
    if (opts.status === 'priority') {
      if (!scores.get(e.key)?.isHighValue) return false
    } else if (opts.status !== 'all') {
      const learned = (reads.get(e.key) ?? 0) >= opts.threshold
      if ((opts.status === 'learned') !== learned) return false
    }
    return true
  })
  const word = (e: VocabEntry) => (opts.script === 'trad' ? e.trad : e.simp)
  const sorters: Record<VocabSort, (a: VocabEntry, b: VocabEntry) => number> = {
    date: (a, b) => b.savedAt - a.savedAt,
    reads: (a, b) => (reads.get(b.key) ?? 0) - (reads.get(a.key) ?? 0),
    priority: (a, b) => score(b) - score(a) || b.savedAt - a.savedAt,
    alpha: (a, b) => a.py.localeCompare(b.py, 'en') || word(a).localeCompare(word(b), 'zh'),
  }
  return out.sort(sorters[opts.sort])
}
