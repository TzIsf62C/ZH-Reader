import { compareTitles } from '../core/sortTitles.ts'
import type { TextMeta } from '../core/types.ts'
import { db, type ReaderDB } from './db.ts'

/** Trims and collapses spaces; an empty result means no tag. */
export function normalizeTag(s: string): string {
  return s.trim().replace(/\s+/g, ' ')
}

/** Every tag in use, sorted the same way as titles. */
export function allTags(metas: TextMeta[]): string[] {
  const seen = new Map<string, string>()
  for (const m of metas) for (const t of m.tags ?? []) if (!seen.has(t.toLowerCase())) seen.set(t.toLowerCase(), t)
  return [...seen.values()].sort(compareTitles)
}

/** Reuses an existing tag's spelling when the new one differs only by case. */
export function canonicalTag(tag: string, existing: string[]): string {
  const t = normalizeTag(tag)
  return existing.find((e) => e.toLowerCase() === t.toLowerCase()) ?? t
}

function merge(current: string[], add: string[], remove: string[]): string[] {
  const drop = new Set(remove.map((t) => t.toLowerCase()))
  const out = current.filter((t) => !drop.has(t.toLowerCase()))
  for (const t of add) if (t && !out.some((o) => o.toLowerCase() === t.toLowerCase())) out.push(t)
  return out
}

/** Adds and removes tags on several texts at once, leaving their other tags alone. */
export async function applyTagChanges(
  textIds: string[],
  add: string[],
  remove: string[],
  database: ReaderDB = db,
): Promise<void> {
  const adding = add.map(normalizeTag).filter(Boolean)
  await database.transaction('rw', database.texts, async () => {
    for (const id of textIds) {
      const meta = await database.texts.get(id)
      if (meta) await database.texts.update(id, { tags: merge(meta.tags ?? [], adding, remove) })
    }
  })
}
