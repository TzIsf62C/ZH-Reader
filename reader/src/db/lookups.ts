import { localDateString } from '../core/dates.ts'
import { priorityConfig, scoreWord } from '../core/priority.ts'
import type { HskLevel } from '../core/types.ts'
import { db, getSettings, type ReaderDB } from './db.ts'
import { addVocab, type VocabSource } from './vocab.ts'

export interface LookupInput {
  key: string
  textId: string
  hsk: HskLevel
  sentence?: string
  /** What to save if this lookup makes the word high-value. */
  vocab: VocabSource
}

export type LookupResult = 'recorded' | 'auto-added'

/**
 * Records one press-and-hold lookup, then auto-adds the word to vocab if its priority score
 * (counting only lookups since the word was last removed from vocab) reaches the threshold.
 * Scores only rise at a lookup, so this is the only moment a word can newly qualify.
 */
export async function recordLookup(
  input: LookupInput,
  now: Date = new Date(),
  database: ReaderDB = db,
): Promise<LookupResult> {
  const at = now.getTime()
  return database.transaction(
    'rw',
    [database.lookups, database.vocab, database.vocabDismissals, database.settings],
    async () => {
      await database.lookups.add({
        key: input.key,
        textId: input.textId,
        date: localDateString(now),
        createdAt: at,
        hsk: input.hsk,
        ...(input.sentence && { sentence: input.sentence }),
      })
      if (await database.vocab.get(input.key)) return 'recorded'
      const dismissed = (await database.vocabDismissals.get(input.key))?.dismissedAt ?? -Infinity
      const events = (await database.lookups.where('key').equals(input.key).toArray()).filter(
        (e) => e.createdAt > dismissed,
      )
      const config = priorityConfig(await getSettings(database))
      if (!scoreWord(events, input.hsk, now, config).isHighValue) return 'recorded'
      await addVocab(input.vocab, database, { autoAddedAt: at })
      return 'auto-added'
    },
  )
}
