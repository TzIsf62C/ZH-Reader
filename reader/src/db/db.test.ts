import Dexie from 'dexie'
import { readFileSync } from 'node:fs'
import { beforeEach, describe, expect, it } from 'vitest'
import { validateTextFile } from '../core/schema.ts'
import type { TextFile } from '../core/types.ts'
import { backupReminderDue, buildBackup, checkBackup, restoreBackup } from './backup.ts'
import { createDb, getSettings, updateSettings, type ReaderDB } from './db.ts'
import { finishText, markUnread } from './finish.ts'
import { buildMeta, buildTextsExport, importTexts, storeText } from './importer.ts'
import { recordLookup } from './lookups.ts'
import { latestQuizAttempts, saveQuizAttempt, scoreQuiz } from './quiz.ts'
import { allTags, applyTagChanges, canonicalTag, normalizeTag } from './tags.ts'
import { addVocab, filterAndSortVocab, removeVocab, vocabSourceFor } from './vocab.ts'
import { computeTotals, rangeTotals, replaySessions, textLevel, wordSeries, wordStatus } from '../core/stats.ts'

const raw = (name: string) => readFileSync(new URL(`../../../samples/${name}`, import.meta.url), 'utf8')
const sample = (name: string): TextFile => {
  const res = validateTextFile(JSON.parse(raw(name)))
  if (!res.ok) throw new Error(res.error)
  return res.data
}

let n = 0
let db: ReaderDB
beforeEach(async () => {
  db = createDb(`test-${++n}`)
  await db.open()
})

describe('import', () => {
  it('a texts export carries only texts and imports into another library without touching its data', async () => {
    const a = sample('sample-simplified.json')
    const b = sample('sample-traditional.json')
    await storeText(a, db)
    await storeText(b, db)
    await finishText(a.textId, { today: '2026-11-16' }, db)
    await db.texts.update(a.textId, { position: 40 })
    await addVocab({ key: '银行', entry: a.words['银行'] }, db)

    const bundle = JSON.parse(JSON.stringify(await buildTextsExport(1_700_000_000_000, db)))
    expect(Object.keys(bundle).sort()).toEqual(['exportedAt', 'format', 'texts', 'version'])
    expect(bundle.texts).toHaveLength(2)
    expect(checkBackup(bundle)).toEqual({ ok: false, error: expect.stringMatching(/texts export/) })

    const other = createDb(`other-${++n}`)
    await other.open()
    await storeText(b, other)
    await finishText(b.textId, { today: '2026-11-10' }, other)
    const statsBefore = await other.wordStats.toArray()
    let asked = 0
    const outcomes = await importTexts(
      [{ name: 'texts.json', text: JSON.stringify(bundle) }],
      async () => (asked++, 'skip'),
      other,
    )
    expect(outcomes.map((o) => o.status).sort()).toEqual(['imported', 'skipped'])
    expect(asked).toBe(1)
    expect(await other.texts.count()).toBe(2)
    expect((await other.texts.get(a.textId))?.position).toBe(0)
    expect((await other.texts.get(a.textId))?.finishedCount).toBe(0)
    expect(await other.wordStats.toArray()).toEqual(statsBefore)
    expect(await other.vocab.count()).toBe(0)
  })

  it('points a full backup dropped on import to Settings', async () => {
    const backup = JSON.stringify(await buildBackup(1, db))
    const [o] = await importTexts([{ name: 'b.json', text: backup }], async () => 'skip', db)
    expect(o).toMatchObject({ status: 'error', message: expect.stringMatching(/Restore it from Settings/) })
  })

  it('adds a valid file and prompts on duplicates', async () => {
    const file = { name: 'a.json', text: raw('sample-simplified.json') }
    const first = await importTexts([file], async () => 'skip', db)
    expect(first[0].status).toBe('imported')
    expect(await db.texts.count()).toBe(1)

    let asked = 0
    const second = await importTexts([file], async () => (asked++, 'skip'), db)
    expect(asked).toBe(1)
    expect(second[0].status).toBe('skipped')

    const third = await importTexts([file], async () => 'replace', db)
    expect(third[0].status).toBe('replaced')
    expect(await db.texts.count()).toBe(1)
  })

  it('rejects unsupported versions and bad JSON without storing anything', async () => {
    const bad = JSON.stringify({ ...JSON.parse(raw('sample-simplified.json')), schemaVersion: 9 })
    const out = await importTexts(
      [
        { name: 'v9.json', text: bad },
        { name: 'x.json', text: '{nope' },
      ],
      async () => 'skip',
      db,
    )
    expect(out.map((o) => o.status)).toEqual(['error', 'error'])
    expect(out[0].message).toMatch(/schemaVersion/)
    expect(await db.texts.count()).toBe(0)
  })

  it('replace keeps position and finish history', async () => {
    const data = sample('sample-simplified.json')
    await storeText(data, db)
    await db.texts.update(data.textId, { position: 12 })
    await finishText(data.textId, { today: '2026-11-16' }, db)
    await applyTagChanges([data.textId], ['Articles'], [], db)
    await storeText(data, db)
    const meta = await db.texts.get(data.textId)
    expect(meta?.position).toBe(12)
    expect(meta?.finishedCount).toBe(1)
    expect(meta?.tags).toEqual(['Articles'])
    expect(meta?.level).toBe('3')
  })
})

describe('tags', () => {
  it('adds and removes tags on several texts, keeping their other tags', async () => {
    const a = sample('sample-simplified.json')
    const b = sample('sample-traditional.json')
    await storeText(a, db)
    await storeText(b, db)
    expect((await db.texts.get(a.textId))?.tags).toEqual([])
    await applyTagChanges([a.textId], ['Book', 'Articles'], [], db)
    await applyTagChanges([a.textId, b.textId], ['  game   guides ', 'articles'], ['book'], db)
    expect((await db.texts.get(a.textId))?.tags).toEqual(['Articles', 'game guides'])
    expect((await db.texts.get(b.textId))?.tags).toEqual(['game guides', 'articles'])
    expect(allTags((await db.texts.toArray()))).toEqual(['Articles', 'game guides'])
    expect(canonicalTag(' ARTICLES ', ['Articles', 'Book'])).toBe('Articles')
    expect(canonicalTag('New', ['Articles'])).toBe('New')
    expect(normalizeTag('  a   b ')).toBe('a b')
  })
})

describe('finish flow', () => {
  it('adds each word count exactly once and records a session', async () => {
    const data = sample('sample-simplified.json')
    await storeText(data, db)
    const res = await finishText(data.textId, { today: '2026-11-16' }, db)
    expect(res.status).toBe('finished')
    const bank = await db.wordStats.get('银行')
    expect(bank?.timesRead).toBe(data.words['银行'].countInText)
    expect(bank?.firstRead).toBe('2026-11-16')
    expect(await db.readingSessions.count()).toBe(1)
    expect((await db.texts.get(data.textId))?.finishedCount).toBe(1)
    expect((await db.readingSessions.toArray())[0].wordCount).toBe(data.stats.wordCount)
  })

  it('requires confirmation on a repeat finish and Cancel changes nothing', async () => {
    const data = sample('sample-simplified.json')
    await storeText(data, db)
    await finishText(data.textId, { today: '2026-11-16' }, db)
    const before = await db.wordStats.toArray()
    const res = await finishText(data.textId, { today: '2026-11-17' }, db)
    expect(res).toEqual({ status: 'needs-confirmation', lastDate: '2026-11-16' })
    expect(await db.wordStats.toArray()).toEqual(before)
    expect(await db.readingSessions.count()).toBe(1)

    const again = await finishText(data.textId, { today: '2026-11-17', confirmRepeat: true }, db)
    expect(again.status).toBe('finished')
    expect((await db.wordStats.get('银行'))?.timesRead).toBe(data.words['银行'].countInText * 2)
    expect((await db.texts.get(data.textId))?.finishedCount).toBe(2)
  })

  it('shows a word with 9 reads as New and the next finish makes it Learned', async () => {
    const data = sample('sample-simplified.json')
    await storeText(data, db)
    await db.wordStats.put({
      key: '护照',
      simp: '护照',
      trad: '護照',
      py: 'hùzhào',
      def: 'passport',
      hsk: null,
      timesRead: 9,
      firstRead: '2026-11-01',
      lastRead: '2026-11-01',
    })
    const settings = await getSettings(db)
    expect(wordStatus(9, settings.learnedThreshold)).toBe('new')
    await finishText(data.textId, { today: '2026-11-16' }, db)
    const stat = await db.wordStats.get('护照')
    expect(stat?.timesRead).toBe(10)
    expect(wordStatus(stat!.timesRead, settings.learnedThreshold)).toBe('learned')
  })

  it('mark unread restores earlier dates and removes words only that text added', async () => {
    const a = sample('sample-simplified.json')
    const b = sample('sample-traditional.json')
    await storeText(a, db)
    await storeText(b, db)
    await finishText(a.textId, { today: '2026-11-16' }, db)
    const afterA = await db.wordStats.toArray()
    await finishText(b.textId, { today: '2026-11-18' }, db)
    expect((await db.wordStats.get('银行'))?.lastRead).toBe('2026-11-18')

    await markUnread(b.textId, db)
    expect(await db.wordStats.toArray()).toEqual(afterA)
    expect((await db.texts.get(b.textId))?.finishedCount).toBe(0)

    await markUnread(a.textId, db)
    expect(await db.wordStats.count()).toBe(0)
  })

  it('mark unread reverses every read of one text and leaves other texts alone', async () => {
    const a = sample('sample-simplified.json')
    const b = sample('sample-traditional.json')
    await storeText(a, db)
    await storeText(b, db)
    await finishText(b.textId, { today: '2026-11-15' }, db)
    const onlyB = await db.wordStats.toArray()
    await finishText(a.textId, { today: '2026-11-16' }, db)
    await finishText(a.textId, { today: '2026-11-17', confirmRepeat: true }, db)
    expect((await db.texts.get(a.textId))?.finishedCount).toBe(2)

    expect(await markUnread(a.textId, db)).toEqual({ undone: 2 })
    expect((await db.texts.get(a.textId))?.finishedCount).toBe(0)
    expect((await db.texts.get(b.textId))?.finishedCount).toBe(1)
    expect(await db.wordStats.toArray()).toEqual(onlyB)
    const active = (await db.readingSessions.toArray()).filter((x) => !x.undone)
    expect(active.map((x) => x.textId)).toEqual([b.textId])

    // unread already: nothing to undo; the first finish counts without asking again
    expect(await markUnread(a.textId, db)).toEqual({ undone: 0 })
    expect((await finishText(a.textId, { today: '2026-11-18' }, db)).status).toBe('finished')
  })

  it('counts simplified and traditional readings toward the same word', async () => {
    const a = sample('sample-simplified.json')
    const b = sample('sample-traditional.json')
    await storeText(a, db)
    await storeText(b, db)
    await finishText(a.textId, { today: '2026-11-16' }, db)
    await finishText(b.textId, { today: '2026-11-17' }, db)
    expect((await db.wordStats.get('银行'))?.timesRead).toBe(
      a.words['银行'].countInText + b.words['银行'].countInText,
    )
    const totals = computeTotals(
      await db.readingSessions.toArray(),
      await db.wordStats.toArray(),
      10,
    )
    expect(totals.textsFinished).toBe(2)
  })
})

describe('vocab', () => {
  it('removing an entry never affects read counts', async () => {
    const data = sample('sample-simplified.json')
    await storeText(data, db)
    await finishText(data.textId, { today: '2026-11-16' }, db)
    await addVocab({ key: '银行', entry: data.words['银行'] }, db)
    const reads = (await db.wordStats.get('银行'))!.timesRead
    await removeVocab('银行', db)
    expect(await db.vocab.count()).toBe(0)
    expect((await db.wordStats.get('银行'))!.timesRead).toBe(reads)
  })

  it('records where the saved definition came from', async () => {
    const res = validateTextFile(JSON.parse(readFileSync(new URL('../../e2e/fixtures/def-sources.json', import.meta.url), 'utf8')))
    if (!res.ok) throw new Error(res.error)
    const words = res.data.words
    await addVocab({
      key: '白诘报社',
      entry: words['白诘报社'],
      def: 'Lucky Clover Gazette (organization)',
      provenance: { defSource: 'glossary', glossary: words['白诘报社'].glossary },
    }, db)
    expect(await db.vocab.get('白诘报社')).toMatchObject({
      def: 'Lucky Clover Gazette (organization)',
      defSource: 'glossary',
      glossary: { file: 'totk.tsv', source: 'https://zelda.kiranico.com/zh-Hant/totk/map' },
    })
    // Entries saved without provenance (older entries, API-mode texts) still work.
    await addVocab({ key: '我', entry: words['我'] }, db)
    expect(await db.vocab.get('我')).not.toHaveProperty('defSource')
  })

  it('filters by HSK level, not-in-HSK and status, and sorts', async () => {
    const data = sample('sample-simplified.json')
    for (const k of ['银行', '护照', '失望']) await addVocab({ key: k, entry: data.words[k] }, db)
    const entries = await db.vocab.toArray()
    const reads = new Map([['银行', 12], ['失望', 1]])
    const base = { threshold: 10, script: 'simp' as const, sort: 'alpha' as const }
    const keys = (o: Partial<Parameters<typeof filterAndSortVocab>[2]>) =>
      filterAndSortVocab(entries, reads, { hsk: 'all', status: 'all', ...base, ...o }).map((e) => e.key)
    expect(keys({ hsk: 'none' })).toEqual(['护照'])
    expect(keys({ hsk: '3' })).toEqual(['银行'])
    expect(keys({ status: 'learned' })).toEqual(['银行'])
    expect(keys({ status: 'new' }).sort()).toEqual(['失望', '护照'].sort())
    expect(keys({ sort: 'reads' })[0]).toBe('银行')
  })
})

describe('lookups and auto-add', () => {
  const day = (d: number) => new Date(2026, 11, d, 12)
  const hold = (key: string, textId: string, when: Date, data: TextFile) =>
    recordLookup(
      { key, textId, hsk: data.words[key].hsk, sentence: '今天我去银行。', vocab: vocabSourceFor(key, { t: key, k: key }, data.words[key]) },
      when,
      db,
    )

  it('auto-adds a word on its second day of lookups, counting each day once', async () => {
    const data = sample('sample-simplified.json')
    // 银行 is HSK 3: one day scores 1.5, two days in one text ≈ 3.0.
    expect(await hold('银行', 'a', day(1), data)).toBe('recorded')
    expect(await hold('银行', 'a', day(1), data)).toBe('recorded')
    expect(await hold('银行', 'a', day(1), data)).toBe('recorded')
    expect(await db.vocab.count()).toBe(0)
    expect(await hold('银行', 'a', day(2), data)).toBe('auto-added')
    const entry = await db.vocab.get('银行')
    expect(entry).toMatchObject({ key: '银行', hsk: '3', autoAddedAt: day(2).getTime(), def: data.words['银行'].def })
    // Every hold is kept, with its sentence.
    expect(await db.lookups.count()).toBe(4)
    expect((await db.lookups.toArray())[0]).toMatchObject({ date: '2026-12-01', sentence: '今天我去银行。' })
  })

  it('leaves an existing vocab entry alone', async () => {
    const data = sample('sample-simplified.json')
    await addVocab({ key: '银行', entry: data.words['银行'] }, db)
    const before = await db.vocab.get('银行')
    await hold('银行', 'a', day(1), data)
    expect(await hold('银行', 'b', day(2), data)).toBe('recorded')
    expect(await db.vocab.get('银行')).toEqual(before)
  })

  it('after a removal, only new lookups can re-add the word', async () => {
    const data = sample('sample-simplified.json')
    await hold('银行', 'a', day(1), data)
    await hold('银行', 'a', day(2), data)
    await removeVocab('银行', db, day(2).getTime() + 1)
    expect(await db.vocabDismissals.get('银行')).toEqual({ key: '银行', dismissedAt: day(2).getTime() + 1 })
    // Old lookups would qualify it, but they no longer count.
    expect(await hold('银行', 'a', day(3), data)).toBe('recorded')
    expect(await db.vocab.count()).toBe(0)
    expect(await hold('银行', 'a', day(4), data)).toBe('auto-added')
    // Lookups are never deleted.
    expect(await db.lookups.count()).toBe(4)
  })

  it('uses the threshold from settings', async () => {
    const data = sample('sample-simplified.json')
    await updateSettings({ priorityThreshold: 1 }, db)
    expect(await hold('银行', 'a', day(1), data)).toBe('auto-added')
  })

  it('filters and sorts vocab by priority', async () => {
    const data = sample('sample-simplified.json')
    for (const k of ['银行', '护照', '失望']) await addVocab({ key: k, entry: data.words[k] }, db)
    const entries = await db.vocab.toArray()
    const scores = new Map([
      ['护照', { priorityScore: 3, lifetimeLookupCount: 3, totalLookups: 3, distinctTexts: 1, isHighValue: true }],
      ['失望', { priorityScore: 1, lifetimeLookupCount: 1, totalLookups: 1, distinctTexts: 1, isHighValue: false }],
    ])
    const opts = { hsk: 'all', threshold: 10, script: 'simp' as const }
    const keys = (status: 'all' | 'priority', sort: 'priority' | 'alpha') =>
      filterAndSortVocab(entries, new Map(), { ...opts, status, sort }, scores).map((e) => e.key)
    expect(keys('priority', 'alpha')).toEqual(['护照'])
    expect(keys('all', 'priority')).toEqual(['护照', '失望', '银行'])
  })

  it('backs up lookups and removals, and restores older backups without them', async () => {
    const data = sample('sample-simplified.json')
    await hold('银行', 'a', day(1), data)
    await removeVocab('护照', db, 5)
    const json = JSON.parse(JSON.stringify(await buildBackup(1, db)))
    const check = checkBackup(json)
    if (!check.ok) throw new Error(check.error)
    const clean = createDb(`clean-${++n}`)
    await clean.open()
    await restoreBackup(check.backup, clean)
    expect(await clean.lookups.toArray()).toEqual(await db.lookups.toArray())
    expect(await clean.vocabDismissals.toArray()).toEqual([{ key: '护照', dismissedAt: 5 }])

    const old = JSON.parse(JSON.stringify(await buildBackup(1, db)))
    delete old.tables.lookups
    delete old.tables.vocabDismissals
    old.tables.vocab = []
    const oldCheck = checkBackup(old)
    if (!oldCheck.ok) throw new Error(oldCheck.error)
    await restoreBackup(oldCheck.backup, clean)
    expect(await clean.lookups.count()).toBe(0)
    expect(await clean.vocabDismissals.count()).toBe(0)

    const bad = JSON.parse(JSON.stringify(await buildBackup(1, db)))
    bad.tables.lookups.push({ key: 3 }, null)
    const badCheck = checkBackup(bad)
    expect(badCheck.ok && badCheck.backup.tables.lookups).toHaveLength(1)
  })
})

describe('backup and restore', () => {
  it('export then restore on a clean install reproduces the same stats', async () => {
    const a = sample('sample-simplified.json')
    const b = sample('sample-traditional.json')
    await storeText(a, db)
    await storeText(b, db)
    await finishText(a.textId, { today: '2026-11-16' }, db)
    await finishText(b.textId, { today: '2026-11-18' }, db)
    await addVocab({ key: '银行', entry: a.words['银行'] }, db)
    await updateSettings({ learnedThreshold: 7, theme: 'dark' }, db)
    await saveQuizAttempt(a.textId, a.quiz!, [1, 0, 0], 1_699_000_000_000, db)

    const backup = await buildBackup(1_700_000_000_000, db)
    const json = JSON.parse(JSON.stringify(backup))
    const check = checkBackup(json)
    expect(check.ok).toBe(true)

    const clean = createDb(`clean-${++n}`)
    await clean.open()
    if (check.ok) await restoreBackup(check.backup, clean)

    const snapshot = async (d: ReaderDB) => ({
      stats: await d.wordStats.orderBy('key').toArray(),
      sessions: await d.readingSessions.toArray(),
      quizAttempts: await d.quizAttempts.toArray(),
      vocab: await d.vocab.toArray(),
      texts: await d.texts.toArray(),
      data: await d.textData.toArray(),
      totals: computeTotals(await d.readingSessions.toArray(), await d.wordStats.toArray(), 7),
      // The Stats charts are rebuilt from the sessions, so a restore redraws the same history.
      history: wordSeries(replaySessions(await d.readingSessions.toArray(), 7), '2026-11-20'),
      rangeTotals: rangeTotals(replaySessions(await d.readingSessions.toArray(), 7), null),
    })
    const restored = await snapshot(clean)
    const original = await snapshot(db)
    expect(restored).toEqual(original)
    expect(restored.quizAttempts).toHaveLength(1)
    const s = await getSettings(clean)
    expect(s.learnedThreshold).toBe(7)
    expect(s.theme).toBe('dark')
    expect(s.lastExportAt).toBe(1_700_000_000_000)
  })

  it('drops malformed provenance from restored vocab and texts', async () => {
    const data = sample('sample-simplified.json')
    await storeText(data, db)
    await addVocab({ key: '银行', entry: data.words['银行'], provenance: { defSource: 'dictionary' } }, db)
    await addVocab({ key: '护照', entry: data.words['护照'] }, db)
    const json = JSON.parse(JSON.stringify(await buildBackup(1_700_000_000_000, db)))
    // A hand-edited or newer backup: an unknown source, and a glossary source that is not text.
    const vocabRow = (key: string) => json.tables.vocab.find((v: { key: string }) => v.key === key)
    const [bank, passport] = [vocabRow('银行'), vocabRow('护照')]
    Object.assign(bank, { defSource: 'official' })
    Object.assign(passport, { defSource: 'glossary', glossary: { file: 'x', source: 5 } })
    json.tables.textData[0].data.words['银行'].defSource = 'official'
    const check = checkBackup(json)
    expect(check.ok).toBe(true)
    if (!check.ok) return
    const clean = createDb(`clean-${++n}`)
    await clean.open()
    await restoreBackup(check.backup, clean)
    expect(await clean.vocab.get('银行')).not.toHaveProperty('defSource')
    const restoredPassport = await clean.vocab.get('护照')
    expect(restoredPassport).toMatchObject({ defSource: 'glossary' })
    expect(restoredPassport).not.toHaveProperty('glossary')
    const text = (await clean.textData.toArray())[0] as unknown as { data: { words: Record<string, object> } }
    expect(text.data.words['银行']).not.toHaveProperty('defSource')
  })

  it('restores a backup made before quiz attempts, and drops malformed attempts', async () => {
    const data = sample('sample-simplified.json')
    await storeText(data, db)
    await saveQuizAttempt(data.textId, data.quiz!, [1, 3, 0], 1_699_000_000_000, db)
    const json = JSON.parse(JSON.stringify(await buildBackup(1_700_000_000_000, db)))

    const old = structuredClone(json)
    delete old.tables.quizAttempts
    const oldCheck = checkBackup(old)
    expect(oldCheck.ok).toBe(true)
    if (!oldCheck.ok) return
    const target = createDb(`clean-${++n}`)
    await target.open()
    await saveQuizAttempt(data.textId, data.quiz!, [0, 0, 0], 1_698_000_000_000, target)
    await restoreBackup(oldCheck.backup, target)
    expect(await target.quizAttempts.count()).toBe(0)

    const good = json.tables.quizAttempts[0]
    json.tables.quizAttempts.push(
      { ...good, id: 90, score: 4 },
      { ...good, id: 91, answers: [1] },
      { ...good, id: 92, textId: '' },
      'x',
    )
    const check = checkBackup(json)
    expect(check.ok).toBe(true)
    if (!check.ok) return
    await restoreBackup(check.backup, target)
    expect(await target.quizAttempts.toArray()).toEqual([good])

    expect(checkBackup({ ...json, tables: { ...json.tables, quizAttempts: {} } }).ok).toBe(false)
  })

  it('restores a backup made before tags and levels, and keeps tags from newer backups', async () => {
    const data = sample('sample-simplified.json')
    await storeText(data, db)
    await applyTagChanges([data.textId], ['Articles'], [], db)
    const json = JSON.parse(JSON.stringify(await buildBackup(1_700_000_000_000, db)))

    const target = createDb(`clean-${++n}`)
    await target.open()
    const fresh = checkBackup(structuredClone(json))
    if (!fresh.ok) throw new Error(fresh.error)
    await restoreBackup(fresh.backup, target)
    expect((await target.texts.get(data.textId))?.tags).toEqual(['Articles'])

    for (const t of json.tables.texts) {
      delete t.tags
      delete t.level
    }
    const old = checkBackup(json)
    if (!old.ok) throw new Error(old.error)
    await restoreBackup(old.backup, target)
    const meta = await target.texts.get(data.textId)
    expect(meta?.tags).toEqual([])
    expect(meta?.level).toBe('3')
  })

  it('rejects files that are not backups', () => {
    expect(checkBackup({ foo: 1 }).ok).toBe(false)
    expect(checkBackup({ format: 'zh-reader-backup', backupVersion: 1, tables: {} }).ok).toBe(false)
  })

  it('reminds after the configured interval', () => {
    const day = 86_400_000
    expect(backupReminderDue(null, 14)).toBe(true)
    expect(backupReminderDue(1000, 14, 1000 + 13 * day)).toBe(false)
    expect(backupReminderDue(1000, 14, 1000 + 14 * day)).toBe(true)
    expect(backupReminderDue(null, 0)).toBe(false)
  })
})

describe('quiz attempts', () => {
  it('scores answers and keeps the latest attempt per text', async () => {
    const a = sample('sample-simplified.json')
    const b = sample('sample-traditional.json')
    // Correct answers in both samples: 1, 3, 0.
    expect(scoreQuiz(a.quiz!, [1, 3, 0])).toBe(3)
    expect(scoreQuiz(a.quiz!, [1, 2, 2])).toBe(1)

    const first = await saveQuizAttempt(a.textId, a.quiz!, [1, 3, 0], 1_000, db)
    expect(first).toMatchObject({ score: 3, total: 3, answers: [1, 3, 0] })
    expect(first.id).toBeDefined()
    await saveQuizAttempt(a.textId, a.quiz!, [0, 3, 1], 3_000, db)
    await saveQuizAttempt(b.textId, b.quiz!, [1, 0, 0], 2_000, db)

    const latest = await latestQuizAttempts(db)
    expect(latest.size).toBe(2)
    expect(latest.get(a.textId)).toMatchObject({ score: 1, takenAt: 3_000 })
    expect(latest.get(b.textId)).toMatchObject({ score: 2, total: 3 })
    expect(await db.quizAttempts.count()).toBe(3)
  })

  it('records the local date and refuses an incomplete attempt', async () => {
    const a = sample('sample-simplified.json')
    const at = new Date(2026, 11, 15, 23, 30).getTime()
    expect((await saveQuizAttempt(a.textId, a.quiz!, [1, 3, 0], at, db)).date).toBe('2026-12-15')
    await expect(saveQuizAttempt(a.textId, a.quiz!, [1, 3], at, db)).rejects.toThrow(/Expected 3 answers/)
    expect(await db.quizAttempts.count()).toBe(1)
  })

  it('keeps quiz attempts when a text is marked unread', async () => {
    const a = sample('sample-simplified.json')
    await storeText(a, db)
    await finishText(a.textId, { today: '2026-12-15' }, db)
    await saveQuizAttempt(a.textId, a.quiz!, [1, 3, 0], 1_000, db)
    expect(await markUnread(a.textId, db)).toEqual({ undone: 1 })
    expect(await db.quizAttempts.count()).toBe(1)
  })

  it('upgrades a version-1 database without losing data', async () => {
    const name = `upgrade-${++n}`
    const v1 = new Dexie(name)
    v1.version(1).stores({
      texts: 'textId, importedAt',
      textData: 'textId',
      wordStats: 'key, timesRead',
      vocab: 'key, savedAt',
      readingSessions: '++id, textId, completedDate',
      settings: 'id',
    })
    const a = sample('sample-simplified.json')
    await v1.table('textData').put({ textId: a.textId, data: a })
    v1.close()

    const upgraded = createDb(name)
    await upgraded.open()
    expect(upgraded.verno).toBe(4)
    expect(await upgraded.lookups.count()).toBe(0)
    expect((await upgraded.textData.get(a.textId))?.data.title).toBe(a.title)
    await saveQuizAttempt(a.textId, a.quiz!, [1, 3, 0], 1_000, upgraded)
    expect(await upgraded.quizAttempts.where('textId').equals(a.textId).count()).toBe(1)
  })

  it('upgrades a version-2 database by filling in each text\'s level and tags', async () => {
    const name = `upgrade-${++n}`
    const v2 = new Dexie(name)
    v2.version(1).stores({
      texts: 'textId, importedAt',
      textData: 'textId',
      wordStats: 'key, timesRead',
      vocab: 'key, savedAt',
      readingSessions: '++id, textId, completedDate',
      settings: 'id',
    })
    v2.version(2).stores({ quizAttempts: '++id, textId, takenAt' })
    const a = sample('sample-simplified.json')
    const long = sample('sample-long.json')
    for (const d of [a, long]) {
      const { level: _level, tags: _tags, ...old } = buildMeta(d)
      await v2.table('texts').put({ ...old, finishedCount: 2 })
      await v2.table('textData').put({ textId: d.textId, data: d })
    }
    v2.close()

    const upgraded = createDb(name)
    await upgraded.open()
    const meta = await upgraded.texts.get(a.textId)
    expect(meta?.tags).toEqual([])
    expect(meta?.level).toBe('3')
    expect(meta?.finishedCount).toBe(2)
    const longMeta = await upgraded.texts.get(long.textId)
    expect(longMeta?.level).toBe(textLevel(long.quiz?.level, long.stats?.hskCoverage))
  })
})
