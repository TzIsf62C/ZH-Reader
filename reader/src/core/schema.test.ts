import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { reconstructSentence, validateTextFile } from './schema.ts'
import type { TextFile } from './types.ts'

const load = (name: string) =>
  JSON.parse(readFileSync(new URL(`../../../samples/${name}`, import.meta.url), 'utf8'))

describe('schema validation', () => {
  it.each(['sample-simplified.json', 'sample-traditional.json', 'sample-long.json'])(
    'accepts %s',
    (name) => {
      expect(validateTextFile(load(name)).ok).toBe(true)
    },
  )

  it('rejects an unsupported schemaVersion with a clear message', () => {
    const res = validateTextFile({ ...load('sample-simplified.json'), schemaVersion: 2 })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error).toMatch(/Unsupported schemaVersion \(2\).*supports version 1/)
  })

  it('rejects a word token without a words entry', () => {
    const data = load('sample-simplified.json') as TextFile
    delete data.words['银行']
    expect(validateTextFile(data).ok).toBe(false)
  })

  it('keeps valid definition provenance and drops malformed provenance without failing', () => {
    const raw = JSON.parse(
      readFileSync(new URL('../../e2e/fixtures/def-sources.json', import.meta.url), 'utf8'),
    )
    const ok = validateTextFile(structuredClone(raw))
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      expect(ok.data.words['白诘报社'].glossary?.file).toBe('totk.tsv')
      expect(ok.data.words['滤水器'].basis?.kind).toBe('transparent_compound')
    }
    raw.words['我'].defSource = 'guess'
    raw.words['我'].basis = { kind: 'components', note: 'x' }
    raw.words['滤水器'].basis = { kind: 'components', note: '' }
    raw.words['白诘报社'].glossary = { file: 'totk.tsv' }
    raw.words['叽萌'].glossary = { file: 'totk.tsv', source: 'derived' }
    const res = validateTextFile(raw)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.data.words['我']).not.toHaveProperty('defSource')
    expect(res.data.words['我']).not.toHaveProperty('basis')
    expect(res.data.words['滤水器']).toMatchObject({ defSource: 'contextual' })
    expect(res.data.words['滤水器']).not.toHaveProperty('basis')
    expect(res.data.words['白诘报社']).not.toHaveProperty('glossary')
    expect(res.data.words['叽萌']).not.toHaveProperty('glossary')
  })

  it('keeps valid token provenance and drops malformed token provenance', () => {
    const raw = JSON.parse(
      readFileSync(new URL('../../e2e/fixtures/def-sources.json', import.meta.url), 'utf8'),
    )
    const [me, go, gazette] = raw.paragraphs[0].sentences[0].tokens
    Object.assign(me, { defSource: 'dictionary' })
    Object.assign(go, { defSource: 'guess', basis: { kind: 'components', note: 'x' } })
    Object.assign(gazette, { defSource: 'glossary', glossary: { file: 'totk.tsv', source: 'derived' } })
    const res = validateTextFile(raw)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    const [okMe, okGo, okGazette] = res.data.paragraphs[0].sentences[0].tokens
    expect(okMe.defSource).toBe('dictionary')
    expect(okGo).not.toHaveProperty('defSource')
    expect(okGo).not.toHaveProperty('basis')
    expect(okGazette.glossary).toEqual({ file: 'totk.tsv', source: 'derived' })
  })

  it('keeps a well-formed inContext sense on a dictionary token and drops any other', () => {
    const raw = JSON.parse(
      readFileSync(new URL('../../e2e/fixtures/def-sources.json', import.meta.url), 'utf8'),
    )
    const sense = { def: 'first person', basis: { kind: 'sentence_context', note: '我去银行' } }
    const [me, go, gazette] = raw.paragraphs[0].sentences[0].tokens
    Object.assign(me, { defSource: 'dictionary', inContext: sense })
    Object.assign(go, {
      defSource: 'dictionary',
      inContext: { ...sense, basis: { kind: 'identified_referent', note: '我去银行' } },
    })
    Object.assign(gazette, {
      defSource: 'glossary',
      glossary: { file: 'totk.tsv', source: 'derived' },
      inContext: sense,
    })
    const res = validateTextFile(raw)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    const [okMe, okGo, okGazette] = res.data.paragraphs[0].sentences[0].tokens
    expect(okMe.inContext).toEqual(sense)
    expect(okGo).not.toHaveProperty('inContext')
    expect(okGazette).not.toHaveProperty('inContext')
  })

  it('drops an inContext whose sense is the unavailable placeholder', () => {
    const raw = JSON.parse(
      readFileSync(new URL('../../e2e/fixtures/def-sources.json', import.meta.url), 'utf8'),
    )
    const [me] = raw.paragraphs[0].sentences[0].tokens
    Object.assign(me, {
      defSource: 'dictionary',
      inContext: {
        def: '[definition unavailable]',
        basis: { kind: 'sentence_context', note: '我去银行' },
      },
    })
    const res = validateTextFile(raw)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.data.paragraphs[0].sentences[0].tokens[0]).not.toHaveProperty('inContext')
  })

  it('keeps a well-formed quiz', () => {
    const res = validateTextFile(load('sample-traditional.json'))
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.data.quiz?.level).toBe('HSK3')
    expect(res.data.quiz?.questions).toHaveLength(3)
    expect(res.data.quiz?.questions[0]).toMatchObject({ kind: 'main_idea', answer: 1 })
    expect(res.data.quiz?.questions[0].options).toHaveLength(4)
  })

  it('imports a text without a quiz', () => {
    const res = validateTextFile(load('sample-long.json'))
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.data).not.toHaveProperty('quiz')
  })

  it('removes unknown quiz fields', () => {
    const raw = load('sample-simplified.json')
    raw.quiz.plan = { ideas: ['x'] }
    raw.quiz.questions[0].note = 'x'
    const res = validateTextFile(raw)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.data.quiz).not.toHaveProperty('plan')
    expect(res.data.quiz?.questions[0]).not.toHaveProperty('note')
  })

  it.each([
    ['not an object', (quiz: Record<string, unknown>) => Object.assign(quiz, { questions: 'x' })],
    ['no questions', (quiz: { questions: unknown[] }) => quiz.questions.splice(0)],
    ['empty level', (quiz: Record<string, unknown>) => Object.assign(quiz, { level: '' })],
    ['bad kind', (quiz: { questions: Record<string, unknown>[] }) => (quiz.questions[1].kind = 'recall')],
    ['empty stem', (quiz: { questions: Record<string, unknown>[] }) => (quiz.questions[1].q = ' ')],
    ['three options', (quiz: { questions: { options: string[] }[] }) => quiz.questions[1].options.pop()],
    ['empty option', (quiz: { questions: { options: string[] }[] }) => (quiz.questions[1].options[2] = '')],
    [
      'duplicate options',
      (quiz: { questions: { options: string[] }[] }) =>
        (quiz.questions[1].options[2] = quiz.questions[1].options[0]),
    ],
    ['answer out of range', (quiz: { questions: Record<string, unknown>[] }) => (quiz.questions[1].answer = 4)],
    ['answer as letter', (quiz: { questions: Record<string, unknown>[] }) => (quiz.questions[1].answer = 'B')],
    ['fractional answer', (quiz: { questions: Record<string, unknown>[] }) => (quiz.questions[1].answer = 1.5)],
  ])('drops the whole quiz, but imports the text, when it has %s', (_name, edit) => {
    const raw = load('sample-simplified.json')
    edit(raw.quiz)
    const res = validateTextFile(raw)
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.data).not.toHaveProperty('quiz')
  })

  it('rejects non-objects and missing paragraphs', () => {
    expect(validateTextFile(null).ok).toBe(false)
    expect(validateTextFile({ ...load('sample-simplified.json'), paragraphs: [] }).ok).toBe(false)
  })

  it('maps 銀行 and 银行 to the same key and counts them together', () => {
    const simp = load('sample-simplified.json') as TextFile
    const trad = load('sample-traditional.json') as TextFile
    const keysOf = (d: TextFile, t: string) =>
      d.paragraphs.flatMap((p) => p.sentences.flatMap((s) => s.tokens)).filter((x) => x.t === t)
    expect(keysOf(simp, '银行')[0].k).toBe('银行')
    expect(keysOf(trad, '銀行')[0].k).toBe('银行')
    expect(trad.words['银行'].trad).toBe('銀行')
    expect(simp.words['银行'].countInText).toBe(4)
  })

  it('reconstructs every sentence to its source text', () => {
    const simp = load('sample-simplified.json') as TextFile
    const s = simp.paragraphs[0].sentences[0]
    expect(reconstructSentence(s.tokens)).toBe('今天我去银行。')
  })

  it('keeps empty translations and local tokens', () => {
    const simp = load('sample-simplified.json') as TextFile
    const last = simp.paragraphs.at(-1)!.sentences[0]
    expect(last.translation).toBe('')
    expect(last.tokens.find((t) => t.k)?.src).toBe('local')
  })
})
