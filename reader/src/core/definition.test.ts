import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { describeDefinition, displayUrl, sourceUrl, UNAVAILABLE, vocabProvenance } from './definition.ts'
import { validateTextFile } from './schema.ts'
import type { TextFile, Token, WordEntry } from './types.ts'

const fixture = (): TextFile => {
  const raw = readFileSync(new URL('../../e2e/fixtures/def-sources.json', import.meta.url), 'utf8')
  const res = validateTextFile(JSON.parse(raw))
  if (!res.ok) throw new Error(res.error)
  return res.data
}

const tokenFor = (data: TextFile, k: string): Token =>
  data.paragraphs.flatMap((p) => p.sentences.flatMap((s) => s.tokens)).find((t) => t.k === k)!

const view = (k: string, data = fixture()) => describeDefinition(tokenFor(data, k), data.words[k])

describe('describeDefinition', () => {
  it('shows a dictionary gloss, with the full dictionary definition when it differs', () => {
    expect(view('我')).toEqual({
      source: 'dictionary',
      label: 'Dictionary',
      def: 'I',
      dictionaryDef: 'I; me',
      detail: null,
    })
    expect(view('去').dictionaryDef).toBeNull()
  })

  it('shows a contextual gloss from the token with its basis, never the placeholder as dictionary', () => {
    expect(view('滤水器')).toEqual({
      source: 'contextual',
      label: 'Contextual',
      def: 'water filter',
      dictionaryDef: null,
      detail: {
        kind: 'basis',
        label: 'From its parts (transparent compound)',
        note: '滤 to filter + 水 water + 器 device',
      },
    })
  })

  it('shows a glossary gloss with its file and a linkable source', () => {
    expect(view('白诘报社')).toEqual({
      source: 'glossary',
      label: 'Glossary',
      def: 'Lucky Clover Gazette (organization)',
      dictionaryDef: null,
      detail: {
        kind: 'glossary',
        file: 'totk.tsv',
        source: 'https://zelda.kiranico.com/zh-Hant/totk/map',
        url: 'https://zelda.kiranico.com/zh-Hant/totk/map',
      },
    })
  })

  it('labels an unknown word and hides the placeholder', () => {
    expect(view('叽萌')).toEqual({
      source: 'unknown',
      label: 'Unknown',
      def: null,
      dictionaryDef: null,
      detail: null,
    })
  })

  it('treats a contextual occurrence without a gloss (local fallback) as unknown', () => {
    const data = fixture()
    const token = { ...tokenFor(data, '滤水器'), def: UNAVAILABLE, src: 'local' as const }
    expect(describeDefinition(token, data.words['滤水器'])).toMatchObject({
      source: 'unknown',
      label: 'Unknown',
      def: null,
      detail: null,
    })
  })

  it('keeps the plain display for files without provenance (API mode)', () => {
    const entry: WordEntry = { simp: '银行', trad: '銀行', py: 'yínháng', def: 'bank; CL:家', countInText: 1, hsk: '3' }
    const token: Token = { t: '银行', k: '银行', py: 'yínháng', def: 'bank', src: 'claude' }
    expect(describeDefinition(token, entry)).toEqual({
      source: null,
      label: 'Claude',
      def: 'bank',
      dictionaryDef: 'bank; CL:家',
      detail: null,
    })
    const local = describeDefinition({ ...token, def: UNAVAILABLE, src: 'local' }, { ...entry, def: UNAVAILABLE })
    expect(local).toMatchObject({ label: 'Local', def: null, dictionaryDef: null })
  })

  it('falls back to the raw basis kind for kinds it does not know', () => {
    const data = fixture()
    data.words['滤水器'].basis = { kind: 'new_kind', note: 'n' }
    expect(view('滤水器', data).detail).toEqual({ kind: 'basis', label: 'new_kind', note: 'n' })
  })
})

describe('sourceUrl', () => {
  it('links only http(s) sources', () => {
    expect(sourceUrl('https://zeldawiki.wiki/wiki/Robbie')).toBe('https://zeldawiki.wiki/wiki/Robbie')
    expect(sourceUrl('derived')).toBeNull()
    expect(sourceUrl('javascript:alert(1)')).toBeNull()
  })
})

describe('displayUrl', () => {
  it('shows host and decoded path', () => {
    expect(displayUrl('https://zeldawiki.wiki/wiki/Robbie/')).toBe('zeldawiki.wiki/wiki/Robbie')
    expect(displayUrl('https://x.org/%E9%9B%99%E5%AD%90')).toBe('x.org/雙子')
  })

  it('shows a malformed escape as written instead of throwing', () => {
    expect(displayUrl('https://wiki.example/100%_Crit')).toBe('wiki.example/100%_Crit')
    expect(displayUrl('https://x/%E4%B8')).toBe('x/%E4%B8')
  })
})

describe('vocabProvenance', () => {
  it('saves what the panel showed', () => {
    const data = fixture()
    const save = (k: string) => vocabProvenance(view(k, data), tokenFor(data, k), data.words[k])
    expect(save('滤水器')).toEqual({ defSource: 'contextual', basis: data.words['滤水器'].basis })
    expect(save('白诘报社')).toEqual({ defSource: 'glossary', glossary: data.words['白诘报社'].glossary })
    expect(save('我')).toEqual({ defSource: 'dictionary' })
    expect(save('叽萌')).toEqual({ defSource: 'unknown' })
  })
})

describe('per-token sources', () => {
  // 雙子 is a glossary override: "Dueling Peaks" in the game, "Gemini (star sign)" in CC-CEDICT.
  const marker = { file: 'totk.tsv', source: 'derived' }
  const entry: WordEntry = {
    simp: '双子', trad: '雙子', py: 'Shuāngzǐ', def: 'Gemini (star sign)', countInText: 2, hsk: null,
    defSource: 'dictionary',
  }
  const place: Token = {
    t: '雙子', k: '双子', py: 'Shuāngzǐ', def: 'Dueling Peaks (place)', src: 'claude',
    defSource: 'glossary', glossary: marker,
  }
  const sign: Token = {
    t: '雙子', k: '双子', py: 'Shuāngzǐ', def: 'Gemini (star sign)', src: 'claude', defSource: 'dictionary',
  }

  it('labels each occurrence with its own source', () => {
    expect(describeDefinition(place, entry)).toEqual({
      source: 'glossary',
      label: 'Glossary',
      def: 'Dueling Peaks (place)',
      dictionaryDef: 'Gemini (star sign)',
      detail: { kind: 'glossary', file: 'totk.tsv', source: 'derived', url: null },
    })
    expect(describeDefinition(sign, entry)).toEqual({
      source: 'dictionary',
      label: 'Dictionary',
      def: 'Gemini (star sign)',
      dictionaryDef: null,
      detail: null,
    })
  })

  it('saves the provenance of the occurrence that was tapped', () => {
    expect(vocabProvenance(describeDefinition(place, entry), place, entry)).toEqual({
      defSource: 'glossary',
      glossary: marker,
    })
    expect(vocabProvenance(describeDefinition(sign, entry), sign, entry)).toEqual({ defSource: 'dictionary' })
  })

  it('keeps a contextual occurrence of a word whose entry is glossary', () => {
    const word: WordEntry = { ...entry, simp: '叽萌', trad: '嘰萌', def: UNAVAILABLE, defSource: 'glossary', glossary: marker }
    const basis = { kind: 'sentence_context', note: '朋友笑着说' }
    const early: Token = { t: '嘰萌', k: '叽萌', py: 'jīméng', def: 'cute (slang)', src: 'claude', defSource: 'contextual', basis }
    expect(describeDefinition(early, word)).toMatchObject({
      source: 'contextual',
      dictionaryDef: null,
      detail: { kind: 'basis', note: '朋友笑着说' },
    })
  })
})
