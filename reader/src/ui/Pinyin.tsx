import { pinyinSyllables } from '../core/pinyin.ts'

/** Pinyin with each syllable colored by tone (1–4); neutral tone and other text keep the text color. */
export function Pinyin({ py, className }: { py: string; className?: string }) {
  return (
    <span className={className}>
      {pinyinSyllables(py).map((part, i) =>
        part.tone >= 1 && part.tone <= 4 ? (
          <span key={i} className={`tone${part.tone}`}>
            {part.text}
          </span>
        ) : (
          part.text
        ),
      )}
    </span>
  )
}
