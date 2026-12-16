const DIGITS: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
}
const UNITS: Record<string, number> = { 十: 10, 百: 100, 千: 1000 }

/** The value of a run of Chinese numerals: 十二 → 12, 一百零五 → 105, 二〇二六 → 2026. */
export function chineseNumeralValue(run: string): number {
  const chars = [...run]
  if (!chars.some((c) => c in UNITS || c === '万')) {
    // No units: read digit by digit, as in years (二〇二六).
    return Number(chars.map((c) => DIGITS[c]).join(''))
  }
  let total = 0
  let section = 0
  let digit = 0
  for (const c of chars) {
    if (c in DIGITS) {
      digit = DIGITS[c]
    } else if (c in UNITS) {
      section += (digit || 1) * UNITS[c]
      digit = 0
    } else if (c === '万') {
      total += (section + digit) * 10_000
      section = 0
      digit = 0
    }
  }
  return total + section + digit
}

const NUMERAL_RUN = /[零〇一二两三四五六七八九十百千万]+/g

/** A title with Chinese numerals turned into Arabic digits, so chapters compare by number. */
export function titleSortKey(title: string): string {
  return title.replace(NUMERAL_RUN, (run) => String(chineseNumeralValue(run)))
}

// Chinese collation sorts by pinyin; numeric compares digit runs by value (2 before 10).
const collator = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' })

export function compareTitles(a: string, b: string): number {
  return collator.compare(titleSortKey(a), titleSortKey(b)) || collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0)
}
