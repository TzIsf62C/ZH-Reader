# What you write: chunk output format

The reader imports schema-v1 JSON. The scripts build the document envelope (`textId`, `stats`, the `words` map with HSK levels and counts) and also fill in `k` and `src`. You write only the per-sentence part for each chunk.

## Chunk input (read-only)

```json
{"chunk": 1, "chunkCount": 4, "script": "trad",
 "sentences": [
   {"id": "p0s0", "text": "昨天我去了銀行。",
    "tokens": [
      {"t": "昨天", "py": "zuó tiān", "candidates": [{"py": "zuó tiān", "def": "yesterday"}]},
      {"t": "我", "py": "wǒ", "candidates": [{"py": "wǒ", "def": "I; me; my"}]},
      {"t": "去", "py": "qù", "candidates": [{"py": "qù", "def": "to go; to go to (a place); ..."}]},
      {"t": "了", "py": "le", "candidates": [{"py": "le", "def": "(completed action marker); ..."},
                                           {"py": "liǎo", "def": "to finish; to understand; ..."}]},
      {"t": "銀行", "py": "yín háng", "candidates": [{"py": "yín háng", "def": "bank"}]},
      {"t": "。"}]}]}
```

- `text` is the exact normalized sentence.
- `tokens` is the local jieba segmentation. It is a starting point, not a requirement.
- `candidates` lists every CC-CEDICT reading for the word. It is `null` when CC-CEDICT has no entry.
- A token holding only `t` is punctuation, numbers, Latin text or whitespace.
- `gaps` (chunk level) lists each word with `null` candidates once: up to three sentences it appears in (`sentences`), up to three sentences in other chunks that contain it (`elsewhere`), and the CC-CEDICT entries of its sub-words and characters (`components`). See [dictionary-gaps.md](dictionary-gaps.md).

## Chunk output (you write this)

A JSON array with one object per input sentence, in the same order and with the same `id`s:

```json
[
  {"id": "p0s0", "translation": "Yesterday I went to the bank.",
   "tokens": [
     {"t": "昨天", "py": "zuótiān", "def": "yesterday"},
     {"t": "我", "py": "wǒ", "def": "I"},
     {"t": "去", "py": "qù", "def": "to go"},
     {"t": "了", "py": "le", "def": "completed-action particle"},
     {"t": "銀行", "py": "yínháng", "def": "bank"},
     {"t": "。"}]}
]
```

A simplified sentence uses the same shape, for example `{"t": "银行", "py": "yínháng", "def": "bank"}`.

A word token may also carry `defSource` (`dictionary`, `contextual`, `glossary` or `unknown`) and, for `contextual` only, `basis: {"kind", "note"}`. Words missing from CC-CEDICT must carry `defSource`. `glossary` is only for terms in a glossary given to `prepare.py --glossary`:

```json
{"t": "滤水器", "py": "lǜshuǐqì", "def": "water filter", "defSource": "contextual",
 "basis": {"kind": "transparent_compound", "note": "滤 to filter + 水 water + 器 device"}}
```

A dictionary token may also carry `inContext: {"def", "basis"}`, a sense the text uses that its CC-CEDICT senses lack. Its `def` stays the dictionary gloss. See "A dictionary word used in a sense its entry lacks" in [dictionary-gaps.md](dictionary-gaps.md):

```json
{"t": "大汉", "py": "Dàhàn", "def": "Han Dynasty",
 "inContext": {"def": "car model name",
               "basis": {"kind": "sentence_context", "note": "p10s0: “大汉”的车型名称"}}}
```

## Assembled output (schema-v1 addendum)

Each word token keeps these fields in the assembled file, because occurrences of one word can come from different sources (an `override` glossed from the glossary in one sentence and from CC-CEDICT in another). The scripts add `glossary: {"file", "source"}` to glossary tokens (the glossary's file name and the row's source URL or `derived`), and `dictionary` or `unknown` to tokens of chunks that fell back to local annotation.

Every word entry in the `words` map also gets a word-level `defSource`, describing its `def`:
- `dictionary` for a word in CC-CEDICT, whose `def` is the dictionary definition, even when some occurrences are glossed from a glossary override.
- Otherwise `glossary` (with the first occurrence's `glossary` marker) if any occurrence is glossary, then `contextual` (with the first `basis`), then `unknown`. These entries keep `def: "[definition unavailable]"`.

A dictionary token keeps its `inContext` sense; word entries never carry one. The report lists each sense in `inContextGlosses` (word, dictionary gloss, sense, basis, sentence ids).

The assembled file may also carry a top-level `quiz`: a multiple-choice comprehension quiz on the whole text, in the text's script. `level` is the reader level the wording targets; each of the 3–5 questions has a `kind` (`main_idea`, `inference` or `vocabulary`), the stem `q`, exactly 4 distinct `options` (shown as A–D) and `answer`, the index (0–3) of the correct option. The reader drops a malformed quiz and imports the text without it.

```json
"quiz": {"level": "HSK3", "questions": [
  {"kind": "main_idea", "q": "这篇短文主要讲了什么？",
   "options": ["作者去银行，很快就换好了钱", "作者去银行换钱，但是没有换成",
               "作者去银行，想找回丢了的护照", "作者在银行帮工作人员工作"], "answer": 1}]}
```

The reader shows the tapped token's `defSource` as the definition's source label, with the basis note or glossary source on demand. It falls back to the entry's provenance for files whose tokens have none. A reader that doesn't know these fields ignores them. API-mode output does not include them.

## Validation (`validate.py`)

A sentence written without `tokens` takes its tokens from the chunk's draft (`draft.py`), if there is one, and is then checked like any other.

1. The ids are exactly the input ids, in order.
2. `translation` is a non-empty string.
3. Joining every `t` gives `text` exactly, character for character. A changed, dropped, added or script-converted character fails this check. (`銀行` written as `银行` in a traditional text fails.)
4. A token is either all Chinese characters, with non-empty `py` and `def`, or contains no Chinese characters at all and has only `t`. A token that mixes the two, such as `"我。"`, fails.
5. A word in CC-CEDICT is `dictionary` (or has no `defSource`), has no `basis`, and has a `def` that shares a word or four-letter stem with one of its senses (any of them, not only those the input shows). The placeholder is rejected for it.
5a. An `inContext` sense is allowed only on a word that rule 5 accepts as `dictionary` and that has no glossary `override` row (a `term` row for a CC-CEDICT word is not used, so it does not block one). It has exactly `def` and `basis`. Its `def` is 12 words or fewer, not the placeholder, and not the dictionary gloss itself. Its `basis.kind` is `sentence_context`, and the note is 200 characters or fewer and quotes two or more characters from the text, other than the word itself.
6. With a `--glossary` file, a word that is not in CC-CEDICT and matches a `term` row, or any word that matches an `override` row, is `glossary`. (An `override` may instead stay `dictionary` where the text uses the dictionary sense.) Its `def` shares a word or four-letter stem with the row's `english`, is 12 words or fewer, and has no `basis`. `glossary` is rejected for a word with no such row, and for a `term` that is in CC-CEDICT; such a `term` follows rule 5.
7. Any other word not in CC-CEDICT has a `defSource` of `unknown` or `contextual`:
   - `unknown`: `def` is exactly `[definition unavailable]`, with no `basis`.
   - `contextual`: `def` is 12 words or fewer and not the placeholder. `basis.kind` is `components`, `transparent_compound`, `sentence_context` or `identified_referent`, and `basis.note` is non-empty, 200 characters or fewer.
   - A component-based note names at least one of the word's characters, and the word must have dictionary components.
   - A `sentence_context` or `identified_referent` note quotes two or more characters from anywhere in the text, other than the word itself.
8. The assembled chunk passes the schema-v1 validator.
