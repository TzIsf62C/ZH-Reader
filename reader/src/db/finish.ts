import { localDateString } from '../core/dates.ts'
import type { ReadingSession, WordStat } from '../core/types.ts'
import { db, type ReaderDB } from './db.ts'

export type FinishResult =
  | { status: 'finished'; session: ReadingSession }
  | { status: 'needs-confirmation'; lastDate: string }
  | { status: 'missing' }

export async function lastFinishDate(textId: string, database: ReaderDB = db): Promise<string | null> {
  const sessions = await database.readingSessions.where('textId').equals(textId).toArray()
  const active = sessions.filter((s) => !s.undone).sort((a, b) => (a.id ?? 0) - (b.id ?? 0))
  return active.length ? active[active.length - 1].completedDate : null
}

/**
 * Marks a text finished. The first finish counts straight away; a repeat finish
 * needs `confirmRepeat` (the UI asks "Count it again?").
 */
export async function finishText(
  textId: string,
  opts: { confirmRepeat?: boolean; today?: string } = {},
  database: ReaderDB = db,
): Promise<FinishResult> {
  const today = opts.today ?? localDateString()
  return database.transaction(
    'rw',
    [database.texts, database.textData, database.wordStats, database.readingSessions],
    async (): Promise<FinishResult> => {
      const meta = await database.texts.get(textId)
      const stored = await database.textData.get(textId)
      if (!meta || !stored) return { status: 'missing' }

      if (meta.finishedCount > 0 && !opts.confirmRepeat) {
        const last = await lastFinishDate(textId, database)
        return { status: 'needs-confirmation', lastDate: last ?? today }
      }

      const counts: Record<string, number> = {}
      for (const [key, w] of Object.entries(stored.data.words)) {
        if (w.countInText > 0) counts[key] = w.countInText
      }

      for (const [key, count] of Object.entries(counts)) {
        const w = stored.data.words[key]
        const prev = await database.wordStats.get(key)
        const next: WordStat = {
          key,
          simp: w.simp,
          trad: w.trad,
          py: w.py,
          def: w.def,
          hsk: w.hsk,
          timesRead: (prev?.timesRead ?? 0) + count,
          firstRead: prev?.firstRead ?? today,
          lastRead: today > (prev?.lastRead ?? '') ? today : prev!.lastRead,
        }
        await database.wordStats.put(next)
      }

      const session: ReadingSession = {
        textId,
        completedDate: today,
        wordCount: Object.values(counts).reduce((a, b) => a + b, 0),
        undone: false,
        counts,
      }
      session.id = await database.readingSessions.add(session)
      await database.texts.update(textId, { finishedCount: meta.finishedCount + 1 })
      return { status: 'finished', session }
    },
  )
}

export async function getLastSession(database: ReaderDB = db): Promise<ReadingSession | undefined> {
  const all = await database.readingSessions.toArray()
  return all.filter((s) => !s.undone).sort((a, b) => (b.id ?? 0) - (a.id ?? 0))[0]
}

/**
 * Reverses sessions and the word counts they added. Runs inside the caller's
 * transaction (texts, wordStats, readingSessions).
 */
async function undoSessions(sessions: ReadingSession[], database: ReaderDB): Promise<void> {
  const ids = new Set(sessions.map((s) => s.id))
  for (const session of sessions) await database.readingSessions.update(session.id!, { undone: true })

  const remaining = (await database.readingSessions.toArray()).filter((s) => !s.undone && !ids.has(s.id))
  const removed: Record<string, number> = {}
  for (const session of sessions) {
    for (const [key, count] of Object.entries(session.counts)) removed[key] = (removed[key] ?? 0) + count
  }
  for (const [key, count] of Object.entries(removed)) {
    const stat = await database.wordStats.get(key)
    if (!stat) continue
    const timesRead = stat.timesRead - count
    if (timesRead <= 0) {
      await database.wordStats.delete(key)
      continue
    }
    const dates = remaining.filter((s) => s.counts[key]).map((s) => s.completedDate).sort()
    await database.wordStats.update(key, {
      timesRead,
      firstRead: dates[0] ?? stat.firstRead,
      lastRead: dates[dates.length - 1] ?? stat.lastRead,
    })
  }

  const perText: Record<string, number> = {}
  for (const session of sessions) perText[session.textId] = (perText[session.textId] ?? 0) + 1
  for (const [textId, n] of Object.entries(perText)) {
    const meta = await database.texts.get(textId)
    if (meta) await database.texts.update(textId, { finishedCount: Math.max(0, meta.finishedCount - n) })
  }
}

/** Reverses the most recent session and the counts it added. */
export async function undoLastFinish(
  database: ReaderDB = db,
): Promise<{ status: 'undone'; session: ReadingSession } | { status: 'nothing' }> {
  return database.transaction(
    'rw',
    [database.texts, database.wordStats, database.readingSessions],
    async () => {
      const session = await getLastSession(database)
      if (!session || session.id === undefined) return { status: 'nothing' as const }
      await undoSessions([session], database)
      return { status: 'undone' as const, session }
    },
  )
}

/** Reverses every read of a text and the counts they added, leaving it unread. */
export async function markUnread(textId: string, database: ReaderDB = db): Promise<{ undone: number }> {
  return database.transaction(
    'rw',
    [database.texts, database.wordStats, database.readingSessions],
    async () => {
      const sessions = (await database.readingSessions.where('textId').equals(textId).toArray()).filter(
        (s) => !s.undone && s.id !== undefined,
      )
      await undoSessions(sessions, database)
      const meta = await database.texts.get(textId)
      if (meta && meta.finishedCount !== 0) await database.texts.update(textId, { finishedCount: 0 })
      return { undone: sessions.length }
    },
  )
}
