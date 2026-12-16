import { describe, expect, it } from 'vitest'
import { chineseNumeralValue, compareTitles, titleSortKey } from './sortTitles.ts'

const sorted = (titles: string[]) => [...titles].sort(compareTitles)

describe('title sorting', () => {
  it('reads Chinese numerals', () => {
    expect(chineseNumeralValue('十')).toBe(10)
    expect(chineseNumeralValue('十一')).toBe(11)
    expect(chineseNumeralValue('二十')).toBe(20)
    expect(chineseNumeralValue('一百零五')).toBe(105)
    expect(chineseNumeralValue('两千三百')).toBe(2300)
    expect(chineseNumeralValue('三万五千')).toBe(35000)
    expect(chineseNumeralValue('二〇二六')).toBe(2026)
    expect(titleSortKey('第十二章 回家')).toBe('第12章 回家')
  })

  it('orders chapters by number, in Arabic or Chinese numerals', () => {
    expect(sorted(['第10章', '第2章', '第1章'])).toEqual(['第1章', '第2章', '第10章'])
    expect(sorted(['第十一章', '第二章', '第十章', '第一章'])).toEqual(['第一章', '第二章', '第十章', '第十一章'])
    expect(sorted(['第十章', '第9章'])).toEqual(['第9章', '第十章'])
  })

  it('orders Chinese titles by pinyin and mixes in English titles', () => {
    expect(sorted(['银行', '爸爸', '中国'])).toEqual(['爸爸', '银行', '中国'])
    expect(sorted(['zebra', 'Apple', 'mango'])).toEqual(['Apple', 'mango', 'zebra'])
    const mixed = sorted(['Guide 2', '去银行', 'Guide 10'])
    expect(mixed.indexOf('Guide 2')).toBeLessThan(mixed.indexOf('Guide 10'))
  })

  it('reverses cleanly', () => {
    const titles = ['第3章', '第1章', '第2章']
    expect([...titles].sort((a, b) => compareTitles(b, a))).toEqual(['第3章', '第2章', '第1章'])
  })
})
