import { describe, expect, it } from 'vitest'
import { pinyinSyllables } from './pinyin.ts'

const tones = (py: string) => pinyinSyllables(py).map((p) => `${p.text}${p.tone}`)

describe('pinyinSyllables', () => {
  it('splits joined syllables and reads their tones', () => {
    expect(tones('jīntiān')).toEqual(['jīn1', 'tiān1'])
    expect(tones('xuéxí')).toEqual(['xué2', 'xí2'])
    expect(tones('nǐhǎo')).toEqual(['nǐ3', 'hǎo3'])
    expect(tones('zàijiàn')).toEqual(['zài4', 'jiàn4'])
  })

  it('keeps capitals and marks the neutral tone as 5', () => {
    expect(tones('Běijīng')).toEqual(['Běi3', 'jīng1'])
    expect(tones('māma')).toEqual(['mā1', 'ma5'])
  })

  it('handles ü, apostrophes and spaces', () => {
    expect(tones('lǜsè')).toEqual(['lǜ4', 'sè4'])
    expect(tones('nǚ')).toEqual(['nǚ3'])
    expect(tones("xī'ān")).toEqual(['xī1', "'0", 'ān1'])
    expect(tones('nǐ hǎo')).toEqual(['nǐ3', ' 0', 'hǎo3'])
  })

  it('prefers one syllable when the letters allow it', () => {
    expect(tones('xiān')).toEqual(['xiān1'])
    expect(tones('èr')).toEqual(['èr4'])
    expect(tones('nǎr')).toEqual(['nǎ3', 'r5'])
  })

  it('splits where two tone marks would share a syllable', () => {
    expect(tones('fāngàn')).toEqual(['fān1', 'gàn4'])
  })

  it('passes text that is not pinyin through as tone 0', () => {
    expect(tones('DVD')).toEqual(['DVD0'])
    expect(tones('ka1 la1')).toEqual(['ka5', '1 0', 'la5', '10'])
    expect(tones('')).toEqual([])
  })
})
