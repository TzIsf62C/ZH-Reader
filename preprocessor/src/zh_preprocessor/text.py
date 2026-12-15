from __future__ import annotations

import re
from collections import Counter
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

import opencc
from opencc import OpenCC

HAN_PATTERN = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\U00020000-\U0002FA1F]+")
_ENDINGS = frozenset("。！？!?")
_CLOSERS = frozenset("」』】）》〉”’\"')")
_HORIZONTAL_SPACE = re.compile(r"[^\S\n]+")
_PARAGRAPH_BREAK = re.compile(r"\n(?:[^\S\n]*\n)+")

_TO_SIMPLIFIED = OpenCC("t2s")
_TO_TRADITIONAL = OpenCC("s2t")


@dataclass(frozen=True)
class Sentence:
    id: str
    text: str


@dataclass(frozen=True)
class ScriptDetection:
    script: str
    ratio: float


def normalize_text(source: str) -> str:
    text = source.replace("\r\n", "\n").replace("\r", "\n").replace("\ufeff", "")
    paragraphs = []
    for raw_paragraph in _PARAGRAPH_BREAK.split(text):
        paragraph = _HORIZONTAL_SPACE.sub(" ", raw_paragraph)
        paragraph = "\n".join(line.strip() for line in paragraph.split("\n")).strip()
        if paragraph:
            paragraphs.append(paragraph)
    return "\n\n".join(paragraphs)


# A text is mixed only when it has a real passage in the other script: one sentence with at
# least this many Chinese characters...
MIXED_MIN_SENTENCE_HAN = 8
# ...of which at least this many belong only to the other script, and none only to the main one.
MIXED_MIN_OTHER_CHARACTERS = 2


_OPENCC_DICTIONARY = Path(opencc.__file__).resolve().parent / "dictionary"


def _opencc_table(name: str) -> dict[str, list[str]]:
    """An OpenCC character table (key, tab, space-separated candidates); empty if missing."""
    path = _OPENCC_DICTIONARY / name
    if not path.is_file():
        return {}
    table = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        key, _, values = line.partition("\t")
        if key and values:
            table[key] = values.split()
    return table


@lru_cache(maxsize=1)
def _not_script_evidence() -> tuple[frozenset[str], frozenset[str]]:
    """Characters OpenCC converts that are nonetheless standard in the script it converts from.

    Returns (simplified-looking, traditional-looking) characters to ignore: those OpenCC lists
    among their own candidates (台 -> 臺 檯 颱 台; 里 -> 裏 里; 托, 准, 岩, 余), and the Taiwan
    and Hong Kong standard forms of OpenCC's traditional characters (羣 -> 群, 祕 -> 秘, 裏 -> 裡).
    """
    simplified_to_traditional = _opencc_table("STCharacters.txt")
    traditional_to_simplified = _opencc_table("TSCharacters.txt")
    regional_forms = {
        form
        for name in ("TWVariants.txt", "HKVariants.txt")
        for forms in _opencc_table(name).values()
        for form in forms
    }
    also_traditional = {
        char for char, forms in simplified_to_traditional.items() if char in forms
    } | regional_forms
    also_simplified = {char for char, forms in traditional_to_simplified.items() if char in forms}
    return frozenset(also_traditional), frozenset(also_simplified)


@lru_cache(maxsize=None)
def character_script(character: str) -> str | None:
    """"trad" or "simp" for a character found only in that script, else None.

    OpenCC converting a character is not enough: it rewrites some characters that are standard
    in traditional text to rarer variants (台 -> 臺, 里 -> 裏, 群 -> 羣), and those count for
    neither script.
    """
    also_traditional, also_simplified = _not_script_evidence()
    if _TO_SIMPLIFIED.convert(character) != character and character not in also_simplified:
        return "trad"
    if _TO_TRADITIONAL.convert(character) != character and character not in also_traditional:
        return "simp"
    return None


def detect_script(text: str) -> ScriptDetection:
    """The text's script: the one with more script-specific characters, or "mixed".

    "mixed" needs a sentence written in the other script: at least MIXED_MIN_SENTENCE_HAN
    Chinese characters, MIXED_MIN_OTHER_CHARACTERS or more of them specific to the other
    script, and none specific to the main one. Scattered characters that only look like the
    other script (平台 or 佛羅里達 in a traditional text) sit in sentences that also hold
    main-script characters, so they never make a text mixed. The ratio is the share of Chinese
    characters that are specifically traditional.
    """
    han_characters = [char for char in text if HAN_PATTERN.fullmatch(char)]
    if not han_characters:
        return ScriptDetection("simp", 0.0)

    counts = Counter(character_script(char) for char in han_characters)
    ratio = round(counts["trad"] / len(han_characters), 4)
    main = "trad" if counts["trad"] > counts["simp"] else "simp"
    other = "simp" if main == "trad" else "trad"
    for paragraph_index, paragraph in enumerate(split_paragraphs(text)):
        for sentence in split_sentences(paragraph, paragraph_index):
            han = [char for char in sentence.text if HAN_PATTERN.fullmatch(char)]
            if len(han) < MIXED_MIN_SENTENCE_HAN:
                continue
            scripts = Counter(character_script(char) for char in han)
            if scripts[other] >= MIXED_MIN_OTHER_CHARACTERS and not scripts[main]:
                return ScriptDetection("mixed", ratio)
    return ScriptDetection(main, ratio)


def split_sentences(paragraph: str, paragraph_index: int) -> list[Sentence]:
    """Split at sentence-ending punctuation (with any closing quotes) and at line breaks.

    A line break ends a sentence even without punctuation, so headings, list items and table
    rows are their own sentences. The newline begins the next sentence, so the sentences
    still join to the paragraph exactly.
    """
    sentences: list[str] = []
    start = 0
    index = 0
    while index < len(paragraph):
        if paragraph[index] == "\n":
            if index > start:
                sentences.append(paragraph[start:index])
                start = index
            index += 1
            continue
        if paragraph[index] not in _ENDINGS:
            index += 1
            continue
        end = index + 1
        while end < len(paragraph) and paragraph[end] in _ENDINGS:
            end += 1
        while end < len(paragraph) and paragraph[end] in _CLOSERS:
            end += 1
        sentences.append(paragraph[start:end])
        start = end
        index = end
    if start < len(paragraph):
        sentences.append(paragraph[start:])
    if not sentences and paragraph:
        sentences.append(paragraph)
    return [
        Sentence(id=f"p{paragraph_index}s{sentence_index}", text=text)
        for sentence_index, text in enumerate(sentences)
        if text
    ]


def split_paragraphs(text: str) -> list[str]:
    return [paragraph for paragraph in _PARAGRAPH_BREAK.split(text) if paragraph]


def canonical_simplified(text: str) -> str:
    return _TO_SIMPLIFIED.convert(text)


def canonical_traditional(text: str) -> str:
    return _TO_TRADITIONAL.convert(text)


def is_han_word(text: str) -> bool:
    return bool(HAN_PATTERN.fullmatch(text))


def contains_han(text: str) -> bool:
    return bool(HAN_PATTERN.search(text))
