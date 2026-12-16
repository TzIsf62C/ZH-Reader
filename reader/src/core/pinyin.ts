/** Tone of a pinyin syllable: 1–4, 5 for the neutral tone, 0 for text that is not a syllable. */
export type Tone = 0 | 1 | 2 | 3 | 4 | 5

export interface PinyinPart {
  text: string
  tone: Tone
}

const SYLLABLES = new Set(
  `a ai an ang ao ba bai ban bang bao bei ben beng bi bian biao bie bin bing bo bu
  ca cai can cang cao ce cei cen ceng cha chai chan chang chao che chen cheng chi chong chou chu chua chuai
  chuan chuang chui chun chuo ci cong cou cu cuan cui cun cuo da dai dan dang dao de dei den deng di dia dian
  diao die ding diu dong dou du duan dui dun duo e ei en eng er fa fan fang fei fen feng fo fou fu ga gai gan
  gang gao ge gei gen geng gong gou gu gua guai guan guang gui gun guo ha hai han hang hao he hei hen heng hm
  hng hong hou hu hua huai huan huang hui hun huo ji jia jian jiang jiao jie jin jing jiong jiu ju juan jue jun
  ka kai kan kang kao ke kei ken keng kong kou ku kua kuai kuan kuang kui kun kuo la lai lan lang lao le lei
  leng li lia lian liang liao lie lin ling liu lo long lou lu luan lun luo lü lüe m ma mai man mang mao me mei
  men meng mi mian miao mie min ming miu mo mou mu n na nai nan nang nao ne nei nen neng ng ni nian niang niao
  nie nin ning niu nong nou nu nuan nun nuo nü nüe o ou pa pai pan pang pao pei pen peng pi pian piao pie pin
  ping po pou pu qi qia qian qiang qiao qie qin qing qiong qiu qu quan que qun ran rang rao re ren reng ri rong
  rou ru rua ruan rui run ruo sa sai san sang sao se sen seng sha shai shan shang shao she shei shen sheng shi
  shou shu shua shuai shuan shuang shui shun shuo si song sou su suan sui sun suo ta tai tan tang tao te teng ti
  tian tiao tie ting tong tou tu tuan tui tun tuo wa wai wan wang wei wen weng wo wu xi xia xian xiang xiao xie
  xin xing xiong xiu xu xuan xue xun ya yan yang yao ye yi yin ying yo yong you yu yuan yue yun za zai zan zang
  zao ze zei zen zeng zha zhai zhan zhang zhao zhe zhei zhen zheng zhi zhong zhou zhu zhua zhuai zhuan zhuang
  zhui zhun zhuo zi zong zou zu zuan zui zun zuo r`.split(/\s+/),
)
const MAX_LEN = 6

const TONE_MARKS: Record<string, Tone> = { '̄': 1, '́': 2, '̌': 3, '̀': 4 }

/** Base letter (lower case, tone mark removed, v read as ü) and tone mark of one character. */
function analyse(ch: string): { base: string; mark: Tone } {
  let mark: Tone = 0
  const stripped = ch.normalize('NFD').replace(/[̀́̄̌]/g, (m) => {
    mark = TONE_MARKS[m]
    return ''
  })
  const base = stripped.normalize('NFC').toLowerCase()
  return { base: base === 'v' ? 'ü' : base, mark }
}

/**
 * Splits a pinyin string such as `jīntiān`, `Běijīng` or `xī'ān` into syllables
 * with their tones. Anything that is not pinyin (spaces, apostrophes, digits,
 * letters that do not parse) comes back with tone 0.
 */
export function pinyinSyllables(py: string): PinyinPart[] {
  const chars = Array.from(py)
  const info = chars.map(analyse)
  const parts: PinyinPart[] = []
  const push = (text: string, tone: Tone) => {
    const last = parts.at(-1)
    if (tone === 0 && last?.tone === 0) last.text += text
    else parts.push({ text, tone })
  }

  let i = 0
  while (i < chars.length) {
    if (!/^[a-zü]$/.test(info[i].base)) {
      push(chars[i], 0)
      i++
      continue
    }
    let j = i
    while (j < chars.length && /^[a-zü]$/.test(info[j].base)) j++
    const split = splitRun(info.slice(i, j))
    if (!split) {
      push(chars.slice(i, j).join(''), 0)
    } else {
      let at = i
      for (const len of split) {
        const tone = info.slice(at, at + len).find((c) => c.mark)?.mark ?? 5
        push(chars.slice(at, at + len).join(''), tone)
        at += len
      }
    }
    i = j
  }
  return parts
}

/** Fewest syllables covering the run, each with at most one tone mark; null if none. */
function splitRun(run: { base: string; mark: Tone }[]): number[] | null {
  const n = run.length
  const best: (number[] | null)[] = [[]]
  for (let end = 1; end <= n; end++) {
    best[end] = null
    for (let len = Math.min(MAX_LEN, end); len >= 1; len--) {
      const prev = best[end - len]
      if (!prev) continue
      const piece = run.slice(end - len, end)
      if (!SYLLABLES.has(piece.map((c) => c.base).join(''))) continue
      if (piece.filter((c) => c.mark).length > 1) continue
      if (!best[end] || prev.length + 1 < best[end]!.length) best[end] = [...prev, len]
    }
  }
  return best[n]
}
