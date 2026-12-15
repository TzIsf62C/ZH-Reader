"""Work-file pipeline for the zh-reader-annotate Claude Code skill.

Claude writes annotations into chunk files inside a session; these commands prepare the
chunks, validate what Claude wrote, and assemble the reader's schema-v1 output.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import sys
import tempfile
from collections import Counter
from pathlib import Path
from typing import Any

import jieba

from .claude import AnnotationError, make_tokens, restore_edge_whitespace
from .glossary import Glossary, GlossaryError, GlossaryRow
from .data import DATA_DIR
from .lexicon import Lexicon
from .pipeline import build_text_file, output_paths
from .schema import (
    BASIS_KINDS,
    DEF_SOURCES,
    IN_CONTEXT_BASIS_KINDS,
    IN_CONTEXT_FIELDS,
    QUIZ_KINDS,
    UNAVAILABLE,
    quiz_errors,
    validate_text_file,
)
from .text import HAN_PATTERN, canonical_simplified, canonical_traditional, contains_han
from .text import detect_script, is_han_word, normalize_text
from .text import split_paragraphs, split_sentences

DEFAULT_CHUNK_SIZE = 20
DEFAULT_RETRIES = 2
DEFAULT_OUTPUT_DIR = Path.home() / "Documents" / "zh-reader-out"
DEFAULT_WORK_ROOT = DATA_DIR / "work"
MAX_CONTEXTUAL_WORDS = 12
MAX_BASIS_NOTE = 200
MAX_EVIDENCE_PARTS = 8
MAX_EVIDENCE_READINGS = 6
MAX_EVIDENCE_DEF = 120
MAX_GAP_SENTENCES = 3
MANIFEST = "manifest.json"
_REPOSITORY = Path(__file__).resolve().parents[3]


class SkillError(RuntimeError):
    pass


# ---------------------------------------------------------------------------
# File helpers


def _write_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(
        "w", encoding="utf-8", newline="\n", dir=path.parent, delete=False
    ) as file:
        json.dump(value, file, ensure_ascii=False, indent=2)
        file.write("\n")
        temporary = Path(file.name)
    os.replace(temporary, path)


def _read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def _chunk_path(work_dir: Path, number: int, kind: str) -> Path:
    return work_dir / "chunks" / f"{number:03d}.{kind}.json"


def _load_manifest(work_dir: Path) -> dict:
    path = work_dir / MANIFEST
    if not path.is_file():
        raise SkillError(f"No manifest in {work_dir}. Run prepare first.")
    return _read_json(path)


def _save_manifest(work_dir: Path, manifest: dict) -> None:
    _write_json(work_dir / MANIFEST, manifest)


def _lexicon(manifest_or_options: dict) -> Lexicon:
    return Lexicon(Path(manifest_or_options["cedict"]), Path(manifest_or_options["hsk"]))


def _glossary(manifest: dict, lexicon: Lexicon) -> Glossary:
    """The glossaries given to prepare, reloaded so validation sees the files' current rows.

    Rows are keyed by `lexicon.key`, as tokens are, so a traditional term matches its
    simplified token even where OpenCC and CC-CEDICT disagree (接著 -> 接着).
    """
    try:
        return Glossary([Path(path) for path in manifest.get("glossaries", [])], lexicon.key)
    except GlossaryError as error:
        raise SkillError(f"{error} (glossaries are fixed at prepare time)") from None


def _inside_repository(path: Path) -> bool:
    if not (_REPOSITORY / ".git").exists():
        return False
    return path.resolve().is_relative_to(_REPOSITORY)


def _progress(work_dir: Path, manifest: dict) -> dict:
    statuses = Counter(chunk["status"] for chunk in manifest["chunks"])
    json_path, source_path, report_path = output_paths(
        Path(manifest["outputDir"]), manifest["textId"]
    )
    return {
        "workDir": str(work_dir),
        "textId": manifest["textId"],
        "title": manifest["title"],
        "script": manifest["script"],
        "sentenceCount": manifest["sentenceCount"],
        "chunkCount": len(manifest["chunks"]),
        "chunksDone": statuses["done"],
        "chunksFallback": statuses["fallback"],
        "chunksPending": [
            chunk["number"] for chunk in manifest["chunks"] if chunk["status"] == "pending"
        ],
        "outputDir": manifest["outputDir"],
        "outputsExist": any(path.exists() for path in (json_path, source_path, report_path)),
    }


# ---------------------------------------------------------------------------
# Dictionary-gap evidence


def _trim_candidates(candidates: list[dict] | None) -> list[dict]:
    trimmed = []
    for candidate in (candidates or [])[:MAX_EVIDENCE_READINGS]:
        definition = candidate["def"]
        if len(definition) > MAX_EVIDENCE_DEF:
            definition = definition[: MAX_EVIDENCE_DEF - 1] + "…"
        trimmed.append({"py": candidate["py"], "def": definition})
    return trimmed


def gap_evidence(word: str, lexicon: Lexicon) -> list[dict]:
    """CC-CEDICT entries for the sub-words and characters of a word missing from CC-CEDICT.

    Longer sub-words come first. Parts keep the word's own script when conversion preserves
    its length.
    """
    key = canonical_simplified(word)
    shown = word if len(word) == len(key) else key
    parts: list[dict] = []
    seen: set[str] = set()
    for length in range(len(shown) - 1, 0, -1):
        for start in range(len(shown) - length + 1):
            sub = shown[start : start + length]
            if sub in seen or not lexicon.keys_for(sub):
                continue
            seen.add(sub)
            parts.append(
                {
                    "part": sub,
                    "candidates": _trim_candidates(lexicon.candidates(sub)),
                }
            )
            if len(parts) >= MAX_EVIDENCE_PARTS:
                return parts
    return parts


def _gap_list(sentences: list[dict], lexicon: Lexicon, whole_text: list) -> list[dict]:
    """One entry per missing word: its sentences here, elsewhere in the text, and components.

    `elsewhere` lets an earlier introduction (美国总统特朗普) support a later bare mention.
    """
    gaps: dict[str, dict] = {}
    chunk_ids = {sentence["id"] for sentence in sentences}
    for sentence in sentences:
        for token in sentence["tokens"]:
            if "candidates" not in token or token["candidates"] is not None:
                continue
            key = lexicon.key(token["t"])
            gap = gaps.get(key)
            if gap is None:
                gap = gaps[key] = {
                    "word": token["t"],
                    "sentences": [],
                    "elsewhere": [
                        {"id": other.id, "text": other.text}
                        for other in whole_text
                        if other.id not in chunk_ids and token["t"] in other.text
                    ][:MAX_GAP_SENTENCES],
                    "components": gap_evidence(token["t"], lexicon),
                }
            if len(gap["sentences"]) < MAX_GAP_SENTENCES and all(
                item["id"] != sentence["id"] for item in gap["sentences"]
            ):
                gap["sentences"].append({"id": sentence["id"], "text": sentence["text"]})
    return list(gaps.values())


# ---------------------------------------------------------------------------
# prepare


def prepare(
    input_path: Path,
    *,
    title: str | None = None,
    script: str = "auto",
    output_dir: Path = DEFAULT_OUTPUT_DIR,
    work_root: Path = DEFAULT_WORK_ROOT,
    chunk_size: int = DEFAULT_CHUNK_SIZE,
    retries: int = DEFAULT_RETRIES,
    cedict: Path | None = None,
    hsk: Path | None = None,
    data_dir: Path = DATA_DIR,
    glossaries: list[Path] | tuple[Path, ...] = (),
) -> dict:
    if chunk_size < 1:
        raise SkillError("--chunk-size must be at least 1.")
    if retries < 0:
        raise SkillError("--retries must be zero or greater.")
    output_dir = output_dir.expanduser().resolve()
    work_root = work_root.expanduser().resolve()
    for label, path in (("Output", output_dir), ("Work", work_root)):
        if _inside_repository(path):
            raise SkillError(
                f"{label} directory {path} is inside the ZH Reader repository; "
                "choose a location outside it."
            )

    source = input_path.expanduser().read_text(encoding="utf-8")
    normalized = normalize_text(source)
    if not normalized:
        raise SkillError("The input contains no text after whitespace normalization.")
    text_id = hashlib.sha1(normalized.encode("utf-8")).hexdigest()
    work_dir = work_root / text_id
    try:
        glossary = Glossary(list(glossaries))
    except GlossaryError as error:
        raise SkillError(str(error)) from None
    glossary_paths = [str(path) for path in glossary.paths]

    if (work_dir / MANIFEST).is_file():
        manifest = _load_manifest(work_dir)
        # The same glossaries in any order: rows never overlap, so order changes nothing.
        if sorted(manifest.get("glossaries", [])) != sorted(glossary_paths):
            raise SkillError(
                f"{work_dir} was prepared with glossaries {manifest.get('glossaries', [])}, "
                f"not {glossary_paths}. Use a new --work-root (or delete that work directory) "
                "to prepare with different glossaries."
            )
        result = _progress(work_dir, manifest)
        result["resumed"] = True
        return result

    lexicon = Lexicon(
        cedict or data_dir / "cedict_ts.u8",
        hsk or data_dir / "complete-hsk-vocabulary.json",
    )
    try:
        # Checked again with CC-CEDICT's keys: 接著 and 接着 are one row's duplicate.
        Glossary(list(glossaries), lexicon.key)
    except GlossaryError as error:
        raise SkillError(str(error)) from None
    detection = detect_script(normalized)
    resolved_script = detection.script if script == "auto" else script

    sentences = [
        sentence
        for paragraph_index, paragraph in enumerate(split_paragraphs(normalized))
        for sentence in split_sentences(paragraph, paragraph_index)
    ]
    chunks = []
    for offset in range(0, len(sentences), chunk_size):
        number = offset // chunk_size + 1
        batch = sentences[offset : offset + chunk_size]
        claude_input = []
        local_result = []
        for sentence in batch:
            segments = lexicon.segment(sentence.text)
            claude_input.append(
                {
                    "id": sentence.id,
                    "text": sentence.text,
                    "tokens": [
                        {
                            "t": segment,
                            "py": lexicon.annotate(segment)["py"],
                            "candidates": lexicon.candidates(segment),
                        }
                        if is_han_word(segment)
                        else {"t": segment}
                        for segment in segments
                    ],
                }
            )
            local_result.append(
                {
                    "id": sentence.id,
                    "translation": "",
                    "tokens": [lexicon.annotate(segment) for segment in segments],
                }
            )
        _write_json(
            _chunk_path(work_dir, number, "input"),
            {
                "chunk": number,
                "chunkCount": (len(sentences) + chunk_size - 1) // chunk_size,
                "script": resolved_script,
                "sentences": claude_input,
                "gaps": _gap_list(claude_input, lexicon, sentences),
            },
        )
        _write_json(_chunk_path(work_dir, number, "local"), local_result)
        chunks.append(
            {
                "number": number,
                "sentenceIds": [sentence.id for sentence in batch],
                "status": "pending",
                "attempts": 0,
                "errors": [],
            }
        )

    (work_dir / "source.txt").write_text(normalized, encoding="utf-8", newline="\n")
    manifest = {
        "textId": text_id,
        "inputPath": str(input_path.expanduser().resolve()),
        "title": title if title is not None else input_path.stem,
        "scriptOption": script,
        "script": resolved_script,
        "outputDir": str(output_dir),
        "chunkSize": chunk_size,
        "retries": retries,
        "cedict": str(lexicon.cedict_path),
        "hsk": str(lexicon.hsk_path),
        "glossaries": glossary_paths,
        "sentenceCount": len(sentences),
        "chunks": chunks,
    }
    _save_manifest(work_dir, manifest)
    result = _progress(work_dir, manifest)
    result["resumed"] = False
    return result


# ---------------------------------------------------------------------------
# next


def next_chunk(work_dir: Path) -> dict:
    manifest = _load_manifest(work_dir)
    for chunk in manifest["chunks"]:
        if chunk["status"] == "pending":
            number = chunk["number"]
            return {
                "done": False,
                "chunk": number,
                "chunkCount": len(manifest["chunks"]),
                "attempts": chunk["attempts"],
                "lastErrors": chunk["errors"],
                "input": str(_chunk_path(work_dir, number, "input")),
                "output": str(_chunk_path(work_dir, number, "output")),
            }
    return {"done": True, **_progress(work_dir, manifest)}


# ---------------------------------------------------------------------------
# draft

MAX_WORD_LENGTH = 8
# Senses that make a poor first gloss when the line has a real one.
_WEAK_SENSE = re.compile(
    r"^(?:\S+ ){0,2}variant of\b|^see\b|^used in\b|^surname\b|^abbr\. for\b|^CL:",
    re.IGNORECASE,
)
# Particles jieba splits off on purpose: a merge of dictionary single characters that would
# swallow one (熱議 中 的 -> 中的 "to hit the target") is not made.
_PARTICLES = frozenset("的了著着地得之")
_SYLLABLE_VOWEL = re.compile(r"^[aeoāáǎàēéěèōóǒò]", re.IGNORECASE)
_UMLAUT = {"u:": "ü", "ū:": "ǖ", "ú:": "ǘ", "ǔ:": "ǚ", "ù:": "ǜ"}


def joined_pinyin(py: str) -> str:
    """CC-CEDICT pinyin as one word: "xīng jì" -> "xīngjì", "Fǎ ěr kē" -> "Fǎ'ěrkē"."""
    for old, new in _UMLAUT.items():
        py = py.replace(old, new).replace(old.upper(), new.upper())
    syllables = py.split()
    if not syllables:
        return py
    word = syllables[0]
    for syllable in syllables[1:]:
        word += ("'" if _SYLLABLE_VOWEL.match(syllable) else "") + syllable
    return word


def _first_sense(definition: str) -> str:
    senses = [sense.strip() for sense in definition.split(";") if sense.strip()]
    if not senses:
        return UNAVAILABLE
    return next((sense for sense in senses if not _WEAK_SENSE.match(sense)), senses[0])


def _frequency(word: str) -> float:
    """log of jieba's corpus frequency for a word (its simplified form); 0 when unseen."""
    jieba.dt.check_initialized()
    return math.log(jieba.dt.FREQ.get(canonical_simplified(word), 0) + 1)


def _draft_readings(text: str, lexicon: Lexicon) -> list:
    """A word's readings, best first: for a traditional token, the lines CC-CEDICT files under
    that traditional headword (後 "back", not 后 "empress"); then real senses before
    cross-references, and common words before proper names."""
    readings = lexicon.readings(text)
    if text != lexicon.key(text):
        readings = lexicon.trad_senses.get(text) or readings
    return sorted(
        readings,
        key=lambda entry: (
            bool(_WEAK_SENSE.match(_first_sense(entry.definition))),
            entry.py[:1].isupper(),
        ),
    )


def _dictionary_token(text: str, lexicon: Lexicon) -> dict:
    entry = _draft_readings(text, lexicon)[0]
    return {"t": text, "py": joined_pinyin(entry.py), "def": _first_sense(entry.definition)}


def _glossary_token(text: str, row: GlossaryRow, lexicon: Lexicon) -> dict:
    py = row.pinyin or joined_pinyin(lexicon.annotate(text)["py"])
    return {"t": text, "py": py, "def": row.english, "defSource": "glossary"}


def _unknown_token(text: str, lexicon: Lexicon) -> dict:
    py = joined_pinyin(str(lexicon.annotate(text)["py"]))
    return {"t": text, "py": py, "def": UNAVAILABLE, "defSource": "unknown"}


def _segment_run(
    tokens: list[dict],
    lexicon: Lexicon,
    glossary: Glossary | None,
    carried: dict[str, dict] | None = None,
) -> list[tuple[dict, str]]:
    """Re-segment a run of adjacent Chinese tokens into CC-CEDICT words and glossary terms.

    Returns (draft token, mark) pairs. jieba's multi-character dictionary words are kept
    ("strong"); the rest (single characters and words missing from CC-CEDICT) are re-split
    into the fewest CC-CEDICT words, which rejoins 重+製 -> 重製 and splits 帶構 -> 帶 + 構成.
    A glossary term or override is preferred and may absorb whole strong words (麥克+勞德).
    A word annotated in an earlier chunk (`carried`, see _carried_annotations) is joined
    the same way and takes that annotation.
    Marks: "" kept, "+" re-segmented, "G" glossary, "C" carried, "!" unknown.
    """
    text = "".join(token["t"] for token in tokens)
    strong: dict[int, int] = {}  # start -> end of each kept dictionary word
    inside: set[int] = set()  # positions strictly inside a strong word
    original: set[tuple[int, int]] = set()
    gap_positions: set[int] = set()  # characters of words missing from CC-CEDICT
    position = 0
    for token in tokens:
        end = position + len(token["t"])
        original.add((position, end))
        if token.get("candidates") and len(token["t"]) > 1:
            strong[position] = end
            inside.update(range(position + 1, end))
        elif not token.get("candidates"):
            gap_positions.update(range(position, end))
        position = end

    def row_for(word: str) -> GlossaryRow | None:
        if glossary is None:
            return None
        row = glossary.get(lexicon.key(word)) or glossary.get(canonical_simplified(word))
        if row is None or (row.kind == "term" and lexicon.keys_for(word)):
            return None  # a term in CC-CEDICT is glossed from the dictionary
        return row

    def mergeable(start: int, end: int) -> bool:
        """Whether a new dictionary word may cover start..end.

        Next to a gap (where jieba went wrong) any word may form, even over jieba's
        dictionary words (補給 + 品用 -> 補給品). Elsewhere jieba's words stand, and a word
        over its single characters may not swallow a particle (熱議 中 的 -> not 中的).
        """
        if (start, end) in original or gap_positions.intersection(range(start, end)):
            return True
        if any(start <= first < end for first in strong):
            return False
        return not _PARTICLES.intersection(text[start:end])

    # Fewest words wins, then fewest single characters, then the commoner words by jieba's
    # frequencies (傭兵 + 隊, not 傭 + 兵隊; 上 + 達到, not 上達 + 到). A glossary term counts
    # as half a word, so it beats the dictionary words it spans.
    size = len(text)
    best: list[tuple | None] = [None] * (size + 1)
    best[0] = ((0.0, 0, 0.0), None, "")
    for start in range(size):
        if best[start] is None or start in inside:
            continue
        (words, singles, rarity), *_ = best[start]
        options = []
        ends = list(range(min(size, start + MAX_WORD_LENGTH), start, -1))
        if start in strong and strong[start] - start > MAX_WORD_LENGTH:
            # jieba's longer dictionary words (中华全国妇女联合会) are kept whole, so the
            # path through their characters, which are all inside, still has an end.
            ends.insert(0, strong[start])
        for end in ends:
            if end in inside:
                continue
            word = text[start:end]
            row = row_for(word)
            if row is not None:
                options.append((end, 0.5, 0, _glossary_token(word, row, lexicon), "G"))
            elif carried and word in carried and end - start > 1:
                options.append((end, 0.5, 0, dict(carried[word]), "C"))
            if strong.get(start) == end:
                options.append((end, 1.0, 0, _dictionary_token(word, lexicon), ""))
            elif end - start > 1 and lexicon.keys_for(word) and mergeable(start, end):
                mark = "" if (start, end) in original else "+"
                options.append((end, 1.0, 0, _dictionary_token(word, lexicon), mark))
        if start not in strong:
            character = text[start]
            if lexicon.keys_for(character):
                mark = "" if (start, start + 1) in original else "+"
                options.append((start + 1, 1.0, 1, _dictionary_token(character, lexicon), mark))
            else:
                options.append((start + 1, 1.0, 1, _unknown_token(character, lexicon), "!"))
        for end, cost, single, token, mark in options:
            score = (words + cost, singles + single, rarity - _frequency(text[start:end]))
            if best[end] is None or score < best[end][0]:
                best[end] = (score, start, (token, mark))

    result: list[tuple[dict, str]] = []
    position = size
    while position > 0:
        _, previous, pair = best[position]
        result.append(pair)
        position = previous
    return result[::-1]


def draft_sentence(
    sentence: dict,
    lexicon: Lexicon,
    glossary: Glossary | None = None,
    carried: dict[str, dict] | None = None,
) -> list[tuple[dict, str]]:
    """Pre-filled (token, mark) pairs for one chunk-input sentence."""
    drafted: list[tuple[dict, str]] = []
    run: list[dict] = []
    for token in sentence["tokens"] + [None]:
        if token is not None and "py" in token:
            run.append(token)
            continue
        if run:
            drafted.extend(_segment_run(run, lexicon, glossary, carried))
            run = []
        if token is not None:
            drafted.append(({"t": token["t"]}, ""))
    return drafted


def _missed_glossary_terms(
    sentence: dict, pairs: list[tuple[dict, str]], lexicon: Lexicon, glossary: Glossary | None
) -> list[str]:
    """Glossary terms in a sentence that the draft did not make one token.

    The draft keeps jieba's dictionary words whole, so a term whose edge jieba joined to a
    neighbor (在 / 艾尔 / 登法 / 环中) cannot be joined; report it for a written correction.
    One-character terms are left out: inside a dictionary word they are usually not the term.
    """
    if glossary is None:
        return []
    text = canonical_simplified(sentence["text"])
    joined = [canonical_simplified(token["t"]) for token, mark in pairs if mark == "G"]
    missed = []
    for row in glossary.rows.values():
        term = canonical_simplified(row.term)
        if len(term) < 2 or term not in text or any(term in word for word in joined):
            continue
        if row.kind == "term" and lexicon.keys_for(row.term):
            continue  # a term in CC-CEDICT is glossed from the dictionary
        missed.append(
            f'{sentence["id"]}: glossary {row.kind} "{row.term}" is in the text but not one '
            "token in the draft. If the text uses it, write the sentence's tokens with it as "
            'one "glossary" token.'
        )
    return missed


def _review_line(token: dict, mark: str, lexicon: Lexicon, seen: set[str]) -> str:
    """One token for the review; a word's other readings are listed at its first use only."""
    if "py" not in token:
        return json.dumps(token["t"], ensure_ascii=False)
    line = f"{mark}{token['t']}[{token['py']}: {token['def']}]"
    if token.get("defSource") is not None or token["t"] in seen:
        return line
    seen.add(token["t"])
    others = [
        f"{joined_pinyin(entry.py)}: {entry.definition[:50]}"
        for entry in _draft_readings(token["t"], lexicon)[1:4]
        if joined_pinyin(entry.py).lower() != token["py"].lower()
        and not _WEAK_SENSE.match(_first_sense(entry.definition))
    ]
    return line + ("{" + " | ".join(others) + "}" if others else "")


_CARRIED_FIELDS = ("t", "py", "def", "defSource", "basis", "inContext")


def _carried_annotations(work_dir: Path, manifest: dict, number: int) -> dict[str, dict]:
    """Annotations written in other validated chunks, to pre-fill the same word here.

    A multi-character word glossed "contextual" or "unknown", or given an inContext sense,
    keeps that annotation where it recurs, so names and terms are written once. One-character
    words are left out: the same character is too often a different word elsewhere (本 as
    "capital" in 回了本, "this" in 本身). The first annotation of a word wins.
    """
    carried: dict[str, dict] = {}
    for chunk in manifest["chunks"]:
        path = _chunk_path(work_dir, chunk["number"], "result")
        if chunk["number"] == number or chunk["status"] != "done" or not path.is_file():
            continue
        for sentence in _read_json(path):
            for token in sentence.get("tokens", []):
                if token.get("p") or len(token.get("t", "")) < 2 or token["t"] in carried:
                    continue
                if token.get("defSource") in ("contextual", "unknown") or token.get("inContext"):
                    kept = {key: token[key] for key in _CARRIED_FIELDS if key in token}
                    if kept.get("defSource") == "dictionary":
                        del kept["defSource"]
                    carried[token["t"]] = kept
    return carried


def _token_spans(tokens: list[dict]) -> list[tuple[int, int]]:
    """Character offsets (start, end) of each token in the sentence its texts join to."""
    spans, position = [], 0
    for token in tokens:
        spans.append((position, position + len(token["t"])))
        position += len(token["t"])
    return spans


def _gap_spans(sentence: dict) -> list[tuple[str, int, int]]:
    """(word, start, end) of each multi-character gap word in a chunk-input sentence."""
    spans = []
    for token, (start, end) in zip(sentence["tokens"], _token_spans(sentence["tokens"])):
        if "candidates" in token and token["candidates"] is None and end - start > 1:
            spans.append((token["t"], start, end))
    return spans


def _covered_gaps(sentence: dict, ranges: list[tuple[int, int]]) -> set[str]:
    """Gap words of a sentence that lie wholly inside one of `ranges`."""
    return {
        word for word, start, end in _gap_spans(sentence)
        if any(first <= start and end <= last for first, last in ranges)
    }


def _missed_carried_words(
    sentence: dict, pairs: list[tuple[dict, str]], carried: dict[str, dict]
) -> list[str]:
    """Carried words in a sentence that the draft could not make one token (jieba joined
    an edge to a neighbor: 静 / 文选), so the sentence needs a written fix."""
    joined = {token["t"] for token, mark in pairs if mark == "C"}
    return [
        f'{sentence["id"]}: "{word}", annotated in an earlier chunk, is in the text but not '
        'one token in the draft. If the text uses it, add a "fix" that makes it one token.'
        for word in carried
        if word in sentence["text"] and word not in joined
    ]


def draft(work_dir: Path, number: int) -> dict:
    """Write a pre-filled annotation for a chunk to its draft file, and a review of it.

    The draft has every token's pinyin and a first gloss, gap words split into CC-CEDICT
    words, glossary terms joined, and words annotated in earlier chunks carried over. A
    sentence in the chunk output that omits "tokens" takes the draft's tokens at validation,
    with any "fix" applied, so only translations and fixes need writing.
    """
    manifest = _load_manifest(work_dir)
    if not any(chunk["number"] == number for chunk in manifest["chunks"]):
        raise SkillError(f"Chunk {number} does not exist.")
    lexicon = _lexicon(manifest)
    glossary = _glossary(manifest, lexicon)
    carried = _carried_annotations(work_dir, manifest, number)
    chunk_input = _read_json(_chunk_path(work_dir, number, "input"))
    drafted = []
    review = []
    missed: list[str] = []
    to_confirm: dict[str, list[str]] = {}
    seen: set[str] = set()
    for sentence in chunk_input["sentences"]:
        pairs = draft_sentence(sentence, lexicon, glossary, carried)
        missed.extend(_missed_glossary_terms(sentence, pairs, lexicon, glossary))
        missed.extend(_missed_carried_words(sentence, pairs, carried))
        tokens = [token for token, _ in pairs]
        carried_ranges = [
            span for span, (_, mark) in zip(_token_spans(tokens), pairs) if mark == "C"
        ]
        confirmed = sorted(_covered_gaps(sentence, carried_ranges))
        item: dict[str, Any] = {"id": sentence["id"], "tokens": tokens}
        if confirmed:
            item["confirmed"] = confirmed
        drafted.append(item)
        open_gaps = [word for word in _gap_words(sentence) if word not in confirmed]
        if open_gaps:
            to_confirm[sentence["id"]] = open_gaps
        review.append(
            f"{sentence['id']} {json.dumps(sentence['text'].strip(), ensure_ascii=False)}\n  "
            + " ".join(_review_line(token, mark, lexicon, seen) for token, mark in pairs)
        )
    path = _chunk_path(work_dir, number, "draft")
    _write_json(path, drafted)
    # The draft must pass validation apart from translations; report what does not.
    checked = [{"id": item["id"], "tokens": item["tokens"], "translation": "-"}
               for item in drafted]
    issues = check_chunk_output(
        chunk_input, checked, lexicon,
        (work_dir / "source.txt").read_text(encoding="utf-8"), glossary,
    )[1]
    return {
        "chunk": number,
        "draft": str(path),
        "output": str(_chunk_path(work_dir, number, "output")),
        "marks": '"+" re-segmented, "G" glossary, "C" carried from an earlier chunk, '
                 '"!" unknown, {..} other readings',
        "gaps": [gap["word"] for gap in chunk_input.get("gaps", [])],
        "review": review,
        "gapsToConfirm": to_confirm,
        "draftIssues": issues + missed,
    }


def _gap_words(sentence: dict) -> list[str]:
    """The sentence's multi-character words missing from CC-CEDICT, in order, once each.

    A one-character gap is drafted "unknown" (or from the glossary), which is never wrong;
    a longer one is split into dictionary words, which is often wrong (雪莉 -> 雪 + 莉).
    """
    return list(dict.fromkeys(word for word, _, _ in _gap_spans(sentence)))


_FIX_CONTROLS = ("n", "all")


def _apply_fixes(
    sentence_id: str, tokens: list[dict], fixes: Any
) -> tuple[list[dict], list[tuple[int, int]], list[str]]:
    """Apply a sentence's "fix" list to its draft tokens.

    Each fix replaces a run of whole draft tokens: {"span": text, "tokens": [...]}, whose
    tokens must join to the span, or the short form {"t": text, "py", "def", ...}, which
    replaces the run joining to "t" with that one token (a changed reading, or a merge such
    as 静 + 文 -> 静文). A span found more than once needs "n" (1 for the first) or
    "all": true. Fixes apply in order, each to the tokens the previous ones left.
    Returns (tokens, the character ranges the fixes replaced, errors).
    """
    if not isinstance(fixes, list):
        return tokens, [], [f'{sentence_id}: "fix" must be a list of objects.']
    ranges: list[tuple[int, int]] = []
    errors: list[str] = []
    for fix in fixes:
        if not isinstance(fix, dict) or not ("span" in fix or "t" in fix):
            errors.append(f'{sentence_id}: each fix needs "span" and "tokens", or "t": {fix!r}')
            continue
        if "span" in fix:
            span, replacement = fix["span"], fix.get("tokens")
        else:
            span = fix["t"]
            replacement = [{key: value for key, value in fix.items() if key not in _FIX_CONTROLS}]
        if (
            not isinstance(span, str) or not span
            or not isinstance(replacement, list)
            or not all(isinstance(token, dict) and isinstance(token.get("t"), str)
                       for token in replacement)
        ):
            errors.append(f'{sentence_id}: malformed fix {fix!r}')
            continue
        if "".join(token["t"] for token in replacement) != span:
            errors.append(
                f'{sentence_id}: the tokens of the fix for "{span}" join to '
                f'"{"".join(token["t"] for token in replacement)}", not to the span.'
            )
            continue
        spans = _token_spans(tokens)
        matches = []  # (first token, one past the last token) of each run joining to span
        for first in range(len(tokens)):
            text, last = "", first
            while last < len(tokens) and len(text) < len(span):
                text += tokens[last]["t"]
                last += 1
            if text == span:
                matches.append((first, last))
        if not matches:
            shown = " | ".join(token["t"] for token in tokens)
            errors.append(
                f'{sentence_id}: fix "{span}" matches no run of whole draft tokens. A span '
                f"starts and ends on token edges; widen it to whole tokens. Draft tokens: {shown}"
            )
            continue
        if fix.get("all") is True:
            chosen = matches
        elif "n" in fix:
            n = fix["n"]
            if not isinstance(n, int) or not 1 <= n <= len(matches):
                errors.append(
                    f'{sentence_id}: fix "{span}" has n={n!r}, but the span occurs '
                    f"{len(matches)} time(s)."
                )
                continue
            chosen = [matches[n - 1]]
        elif len(matches) > 1:
            errors.append(
                f'{sentence_id}: fix "{span}" occurs {len(matches)} times; add "n" '
                '(1 for the first) or "all": true.'
            )
            continue
        else:
            chosen = matches
        for first, last in reversed(chosen):
            ranges.append((spans[first][0], spans[last - 1][1]))
            tokens = tokens[:first] + [dict(token) for token in replacement] + tokens[last:]
    return tokens, ranges, errors


def _with_draft_tokens(
    work_dir: Path, number: int, output: Any, chunk_input: dict
) -> tuple[Any, list[str]]:
    """Fill sentences written without "tokens" from the chunk's draft, applying any "fix".

    Returns (output, errors). The draft's split of a gap word is a guess, and taking it
    unread would present the split's glosses as dictionary facts, so each multi-character
    gap word must be confirmed: by written "tokens", by a fix whose span covers it, by
    naming it in "keep" when the draft's split is right, or by a carried annotation (see
    _carried_annotations). Unconfirmed sentences are still filled, so the rest of the chunk
    is checked in the same pass, but the errors fail validation.
    """
    path = _chunk_path(work_dir, number, "draft")
    # check_chunk_output also accepts {"sentences": [...]}.
    if isinstance(output, dict) and isinstance(output.get("sentences"), list):
        output = output["sentences"]
    if not isinstance(output, list):
        return output, []
    drafted = (
        {item["id"]: item for item in _read_json(path)} if path.is_file() else {}
    )
    sentences = {sentence["id"]: sentence for sentence in chunk_input["sentences"]}
    filled, errors = [], []
    for item in output:
        if not isinstance(item, dict) or "tokens" in item or item.get("id") not in sentences:
            if isinstance(item, dict) and "tokens" in item and ("fix" in item or "keep" in item):
                errors.append(
                    f'{item.get("id")}: give either "tokens" or "fix"/"keep", not both.'
                )
            filled.append(item)
            continue
        sentence_id = item["id"]
        if sentence_id not in drafted:
            if "fix" in item or "keep" in item:
                errors.append(f'{sentence_id}: "fix" and "keep" need the draft; run draft first.')
            filled.append(item)
            continue
        tokens, ranges, fix_errors = _apply_fixes(
            sentence_id, drafted[sentence_id]["tokens"], item.get("fix", [])
        )
        errors.extend(fix_errors)
        gaps = _gap_words(sentences[sentence_id])
        keep = item.get("keep", [])
        if not isinstance(keep, list) or not all(isinstance(word, str) for word in keep):
            errors.append(f'{sentence_id}: "keep" must be a list of gap words.')
            keep = []
        for word in keep:
            if word not in gaps:
                errors.append(
                    f'{sentence_id}: "keep" names "{word}", which is not one of its gap words '
                    f"({', '.join(gaps) or 'none'})."
                )
        confirmed = (
            set(keep)
            | set(drafted[sentence_id].get("confirmed", []))
            | _covered_gaps(sentences[sentence_id], ranges)
        )
        open_gaps = [word for word in gaps if word not in confirmed]
        if open_gaps:
            errors.append(
                f"{sentence_id}: dictionary gaps not confirmed ({', '.join(open_gaps)}). For each, "
                'add a "fix" whose span covers it (a contextual or unknown token, or a better '
                'split), or name it in "keep" if the draft\'s split is right.'
            )
        filled.append({key: value for key, value in item.items() if key not in ("fix", "keep")}
                      | {"tokens": tokens})
    return filled, errors


# ---------------------------------------------------------------------------
# validate


def check_chunk_output(
    chunk_input: dict,
    output: Any,
    lexicon: Lexicon,
    source_text: str | None = None,
    glossary: Glossary | None = None,
) -> tuple[list[dict], list[str]]:
    """Return (accepted sentences, errors). Sentences are only usable when errors is empty.

    `source_text` is the whole text; context quotes in a basis note are checked against it
    (an introduction in an earlier chunk can support a later mention). It defaults to the
    chunk's own sentences.
    """
    expected = chunk_input["sentences"]
    if isinstance(output, dict) and isinstance(output.get("sentences"), list):
        output = output["sentences"]
    if not isinstance(output, list):
        return [], ["Output must be a JSON array of sentence objects."]

    errors: list[str] = []
    expected_ids = [sentence["id"] for sentence in expected]
    output_ids = [item.get("id") if isinstance(item, dict) else None for item in output]
    if output_ids != expected_ids:
        missing = [sentence_id for sentence_id in expected_ids if sentence_id not in output_ids]
        extra = [sentence_id for sentence_id in output_ids if sentence_id not in expected_ids]
        detail = []
        if missing:
            detail.append(f"missing {missing}")
        if extra:
            detail.append(f"unexpected {extra}")
        if not detail:
            detail.append("wrong order")
        errors.append(
            f"Sentence ids must be exactly {expected_ids} in order ({'; '.join(detail)})."
        )

    by_id = {item.get("id"): item for item in output if isinstance(item, dict)}
    context_text = source_text or "\n".join(sentence["text"] for sentence in expected)
    accepted = []
    for sentence in expected:
        item = by_id.get(sentence["id"])
        if item is None:
            continue
        # A dropped line break at the sentence's edge is restored before checking, so the
        # written items still line up one-to-one with the tokens.
        written_tokens = restore_edge_whitespace(sentence["text"], item.get("tokens"))
        try:
            translation, tokens = make_tokens(
                sentence["text"], item.get("translation"), written_tokens, lexicon.key
            )
        except AnnotationError as error:
            errors.append(f"{sentence['id']}: {error}{_join_hint(sentence['text'], item)}")
            continue
        # make_tokens keeps one token per written item, in order.
        for written, token in zip(written_tokens, tokens):
            if token.get("p") is True:
                continue
            for error in _definition_errors(written, token, lexicon, context_text, glossary):
                errors.append(f'{sentence["id"]}: "{token["t"]}" {error}')
            for error in _in_context_errors(written, token, lexicon, context_text, glossary):
                errors.append(f'{sentence["id"]}: "{token["t"]}" {error}')
        accepted.append({"id": sentence["id"], "translation": translation, "tokens": tokens})

    if not errors:
        errors.extend(_schema_errors(accepted, lexicon))
    return accepted, errors


_GLOSS_WORD = re.compile(r"[a-z]+")
_GLOSS_STOPWORDS = frozenset(
    "a an the to of in on at by for with as or and be is are sb sth one one's oneself "
    "its it etc used e g also".split()
)


def _gloss_words(text: str) -> list[str]:
    return _GLOSS_WORD.findall(text.lower().replace("'s", ""))


def _sense_form(sense: str) -> str:
    """A sense compared loosely: case, spacing, a leading "to " and end punctuation ignored."""
    text = " ".join(sense.lower().split()).strip(" .;,")
    return text[3:] if text.startswith("to ") else text


def _same_sense(definition: str, senses: list[str]) -> str | None:
    """The sense a definition restates, if it is one of `senses` up to _sense_form."""
    wanted = _sense_form(definition)
    return next((sense for sense in senses if _sense_form(sense) == wanted), None)


def gloss_matches_dictionary(gloss: str, key: str, lexicon: Lexicon) -> bool:
    """True when a gloss reuses wording from one of the word's CC-CEDICT senses.

    A gloss may shorten or pick among senses, but it must share a content word (or a
    four-letter stem, so "warning" matches "to warn") with any of its senses, including
    those past the MAX_SENSES shown in chunk files. This catches a
    definition replaced by an unrelated one; it cannot judge subtle paraphrase.
    """
    return gloss_shares_wording(gloss, lexicon.all_senses.get(key, []))


def gloss_shares_wording(gloss: str, references: list[str]) -> bool:
    """True when a gloss shares a content word or four-letter stem with any reference text."""
    dictionary = {word for reference in references for word in _gloss_words(reference)}
    written = _gloss_words(gloss)
    content = [word for word in written if word not in _GLOSS_STOPWORDS] or written
    for word in content:
        if word in dictionary:
            return True
        if len(word) >= 4 and any(len(d) >= 4 and d[:4] == word[:4] for d in dictionary):
            return True
    return False


def _evidence_hint(word: str, lexicon: Lexicon) -> str:
    parts = gap_evidence(word, lexicon)
    if not parts:
        return "No CC-CEDICT entries exist for its characters."
    summary = [
        f"{part['part']} = " + " / ".join(c["def"] for c in part["candidates"][:2])
        for part in parts
    ]
    return "Component evidence: " + json.dumps(summary, ensure_ascii=False)


def _glossary_errors(written: dict, token: dict, row: GlossaryRow | None) -> list[str]:
    """Check a token written with defSource "glossary" and record its provenance."""
    if row is None:
        return [
            'has defSource "glossary", but it is not a term or override row in the '
            "glossaries given to prepare. Use the defSource its evidence supports."
        ]
    errors = []
    definition = token["def"]
    if written.get("basis") is not None:
        errors.append('is a glossary gloss; remove its "basis" (the glossary row is the source).')
    if definition == UNAVAILABLE or not gloss_shares_wording(definition, [row.english]):
        errors.append(
            f"has the def {json.dumps(definition)}, which shares no word with its glossary "
            f"english {json.dumps(row.english)} ({row.file} line {row.line}). Keep at least "
            "one of its words."
        )
    elif len(definition.split()) > MAX_CONTEXTUAL_WORDS:
        errors.append(
            f"has a glossary gloss of {len(definition.split())} words; the limit is "
            f"{MAX_CONTEXTUAL_WORDS}."
        )
    if not errors:
        token["defSource"] = "glossary"
        token["glossary"] = row.marker
    return errors


def _definition_errors(
    written: dict,
    token: dict,
    lexicon: Lexicon,
    context_text: str,
    glossary: Glossary | None = None,
) -> list[str]:
    """Check one word token's defSource/basis and record them on the token."""
    key = token["k"]
    source = written.get("defSource")
    basis = written.get("basis")
    definition = token["def"]
    row = (glossary.get(key) or glossary.get(canonical_simplified(token["t"]))) if glossary else None

    if source == "glossary":
        if row is not None and row.kind == "term" and key in lexicon:
            return [
                f"is in CC-CEDICT, and its glossary row ({row.file} line {row.line}) is a "
                '"term", not an "override", so CC-CEDICT wins: use "defSource": "dictionary". '
                f"Candidates: {_candidate_hint(lexicon, token['t'])}"
            ]
        return _glossary_errors(written, token, row)
    if row is not None and (row.kind == "override" or key not in lexicon):
        # A glossary term is tagged "glossary", so the reader can show where it came from.
        if row.kind == "override" and key in lexicon and source in (None, "dictionary"):
            pass  # an override may still be used in its CC-CEDICT sense
        else:
            return [
                f"is in the glossary ({row.file} line {row.line}: {json.dumps(row.english)}). "
                'Write "defSource": "glossary" with a def that keeps a word of that english, '
                'and no basis.'
            ]

    if key in lexicon:
        token["defSource"] = "dictionary"
        hint = f"Candidates: {_candidate_hint(lexicon, token['t'])}"
        if source not in (None, "dictionary"):
            return [
                f'is in CC-CEDICT, so its defSource must be "dictionary" (or omitted), not '
                f'{json.dumps(source)}. Gloss it from a dictionary sense. {hint}'
            ]
        if basis is not None:
            return ['is in CC-CEDICT; dictionary words take no "basis". Remove it.']
        if definition == UNAVAILABLE:
            return [
                f'is in CC-CEDICT, so its def must be a gloss from a dictionary sense, not '
                f'"{UNAVAILABLE}". {hint}'
            ]
        if not gloss_matches_dictionary(definition, key, lexicon):
            return [
                f"has the def {json.dumps(definition)}, which matches no CC-CEDICT sense. "
                "Do not replace dictionary definitions: choose the sense that fits and keep "
                f"at least one of its words. {hint}{_more_senses_hint(lexicon, token['t'], key)}"
            ]
        return []

    fix = (
        f'Write "defSource": "unknown" with def exactly "{UNAVAILABLE}", or, only if the '
        'evidence supports it, "defSource": "contextual" with a short def and a "basis".'
    )
    if source is None:
        return [
            f"is not in CC-CEDICT, so it needs a defSource. {fix} "
            f"{_evidence_hint(token['t'], lexicon)}"
        ]
    if source == "dictionary":
        return [f'is not in CC-CEDICT, so its defSource cannot be "dictionary". {fix}']
    if source not in DEF_SOURCES:
        return [f"has an unrecognized defSource {json.dumps(source)}. {fix}"]
    token["defSource"] = source

    if source == "unknown":
        errors = []
        if definition != UNAVAILABLE:
            errors.append(
                f'is "unknown", so its def must be exactly "{UNAVAILABLE}", not '
                f'{json.dumps(definition)}. Use "contextual" with a basis if you have evidence.'
            )
        if basis is not None:
            errors.append('is "unknown"; remove its "basis" (only contextual glosses take one).')
        return errors

    errors = []
    if definition == UNAVAILABLE:
        errors.append(f'is "contextual" but has no gloss. Use "unknown" for "{UNAVAILABLE}".')
    elif len(definition.split()) > MAX_CONTEXTUAL_WORDS:
        errors.append(
            f"has a contextual gloss of {len(definition.split())} words; the limit is "
            f'{MAX_CONTEXTUAL_WORDS}. Shorten it, or use "unknown".'
        )
    kinds = ", ".join(f'"{kind}"' for kind in BASIS_KINDS)
    if (
        not isinstance(basis, dict)
        or not isinstance(basis.get("note"), str)
        or not basis["note"].strip()
    ):
        errors.append(
            'is "contextual" but has no valid basis. Add "basis": {"kind": one of '
            f'{kinds}, "note": the evidence}}, or use "unknown". '
            f"{_evidence_hint(token['t'], lexicon)}"
        )
        return errors
    kind, note = basis.get("kind"), basis["note"].strip()
    if kind not in BASIS_KINDS:
        errors.append(
            f"has an unrecognized basis kind {json.dumps(kind)}; use one of {kinds}, "
            'or "unknown".'
        )
        return errors
    if len(note) > MAX_BASIS_NOTE:
        errors.append(f"has a basis note over {MAX_BASIS_NOTE} characters. Shorten it.")
    if kind in ("components", "transparent_compound"):
        parts = gap_evidence(token["t"], lexicon)
        if len(key) < 2 or not parts:
            errors.append(
                f'has basis "{kind}", but it has no dictionary components to build on. '
                'Use "sentence_context" if the text explains it, otherwise "unknown".'
            )
        elif not any(char in note for char in token["t"] + key):
            errors.append(
                f'has basis "{kind}", but the note names none of its characters. Name the '
                f"components the gloss comes from. {_evidence_hint(token['t'], lexicon)}"
            )
    elif not _quotes_context(note, token["t"], context_text):
        what = (
            "the identifying words (a role, title, work or event; two or more characters, "
            "other than the name itself), or give only the kind of name"
            if kind == "identified_referent"
            else "the words (two or more characters, other than the word itself) that "
            "establish the meaning"
        )
        errors.append(
            f'has basis "{kind}", but the note quotes nothing from the text. Quote {what}, '
            'or use "unknown".'
        )
    if not errors:
        token["basis"] = {"kind": kind, "note": note}
    return errors


def _in_context_errors(
    written: dict,
    token: dict,
    lexicon: Lexicon,
    context_text: str,
    glossary: Glossary | None = None,
) -> list[str]:
    """Check a dictionary token's optional inContext sense and record it on the token.

    inContext is for a sense the text uses that none of the word's CC-CEDICT senses covers
    (大汉 named as a car model). The token's def stays a dictionary gloss; the sense the
    text gives is a separate, labeled claim with evidence quoted from the text.
    """
    value = written.get("inContext")
    if value is None:
        return []
    if token["k"] not in lexicon:
        return [
            'has an "inContext" sense, which only a CC-CEDICT word may carry. A word missing '
            'from CC-CEDICT takes a "contextual" gloss instead; remove "inContext".'
        ]
    row = (
        glossary.get(token["k"]) or glossary.get(canonical_simplified(token["t"]))
        if glossary
        else None
    )
    if row is not None and row.kind == "override":
        # A "term" row for a CC-CEDICT word is not used (CC-CEDICT wins), so the text's
        # sense may still need inContext; an override row already gives it.
        return [
            f"has a glossary override row ({row.file} line {row.line}), so its sense in this "
            'text comes from there: use "defSource": "glossary" and remove "inContext".'
        ]
    shape = '"inContext": {"def": the sense in this text, "basis": {"kind": "sentence_context", "note": the evidence}}'
    if not isinstance(value, dict) or set(value) != set(IN_CONTEXT_FIELDS):
        return [f"has a malformed inContext. Write {shape}, or remove it."]
    errors = []
    definition, basis = value.get("def"), value.get("basis")
    if not isinstance(definition, str) or not definition.strip() or definition == UNAVAILABLE:
        errors.append(f"has an inContext with no sense. Write {shape}, or remove it.")
    else:
        definition = definition.strip()
        if len(definition.split()) > MAX_CONTEXTUAL_WORDS:
            errors.append(
                f"has an inContext sense of {len(definition.split())} words; the limit is "
                f"{MAX_CONTEXTUAL_WORDS}. Shorten it."
            )
        sense = _same_sense(definition, [token["def"], *lexicon.all_senses.get(token["k"], [])])
        if sense is not None:
            errors.append(
                f'has an inContext sense that CC-CEDICT already has ("{sense}"). Use '
                "inContext only when no CC-CEDICT sense fits the text; otherwise gloss the "
                "word with that sense and remove inContext."
            )
    kinds = " or ".join(f'"{kind}"' for kind in IN_CONTEXT_BASIS_KINDS)
    if (
        not isinstance(basis, dict)
        or not isinstance(basis.get("note"), str)
        or not basis["note"].strip()
    ):
        errors.append(f"has an inContext with no valid basis. Write {shape}, or remove it.")
        return errors
    kind, note = basis.get("kind"), basis["note"].strip()
    if kind not in IN_CONTEXT_BASIS_KINDS:
        errors.append(
            f"has an inContext basis kind {json.dumps(kind)}; it must be {kinds}, with "
            "evidence quoted from the text. inContext never identifies a person."
        )
        return errors
    if len(note) > MAX_BASIS_NOTE:
        errors.append(f"has an inContext basis note over {MAX_BASIS_NOTE} characters. Shorten it.")
    if not _quotes_context(note, token["t"], context_text):
        errors.append(
            "has an inContext basis note that quotes nothing from the text. Quote the words "
            "(two or more characters, other than the word itself) that establish the sense, "
            "or remove inContext."
        )
    if not errors:
        token["inContext"] = {"def": definition, "basis": {"kind": kind, "note": note}}
    return errors


def _quotes_context(note: str, word: str, text: str) -> bool:
    context = text.replace(word, "\n")
    for run in HAN_PATTERN.findall(note):
        if any(run[i : i + 2] in context for i in range(len(run) - 1)):
            return True
    return False


HINT_READINGS = 6
HINT_WIDTH = 160


def _shown_readings(lexicon: Lexicon, word: str) -> list[tuple[str, str]]:
    """(pinyin, definition) as the candidate hint shows them: capped and truncated."""
    shown = []
    for candidate in (lexicon.candidates(word) or [])[:HINT_READINGS]:
        definition = candidate["def"]
        if len(definition) > HINT_WIDTH:
            definition = definition[: HINT_WIDTH - 1] + "…"
        shown.append((candidate["py"], definition))
    return shown


def _candidate_hint(lexicon: Lexicon, word: str) -> str:
    return json.dumps(
        [f"[{py}] {definition}" for py, definition in _shown_readings(lexicon, word)],
        ensure_ascii=False,
    )


def _more_senses_hint(lexicon: Lexicon, word: str, key: str, limit: int = 30) -> str:
    """The senses past those the candidate hint shows (chunk files cap each reading).

    A sense counts as shown only when it appears whole between the "; " separators of a
    shown definition, so a short sense ("he") is not taken as shown inside a longer one.
    """
    shown = [f"; {definition.rstrip('…')}; " for _, definition in _shown_readings(lexicon, word)]
    senses = dict.fromkeys(lexicon.all_senses.get(key, []))
    more = [sense for sense in senses if not any(f"; {sense}; " in text for text in shown)]
    if not more:
        return ""
    return f" More senses: {json.dumps(more[:limit], ensure_ascii=False)}"


def _join_hint(expected: str, item: dict) -> str:
    tokens = item.get("tokens")
    if not isinstance(tokens, list):
        return ""
    joined = "".join(
        token["t"] for token in tokens if isinstance(token, dict) and isinstance(token.get("t"), str)
    )
    if joined == expected:
        return ""
    index = next(
        (i for i, (a, b) in enumerate(zip(joined, expected)) if a != b),
        min(len(joined), len(expected)),
    )
    return (
        f" Joined tokens differ from the source at character {index}: "
        f"expected {expected[index:index + 6]!r}, got {joined[index:index + 6]!r}."
    )


def _schema_errors(sentences: list[dict], lexicon: Lexicon) -> list[str]:
    counts: Counter[str] = Counter(
        token["k"] for sentence in sentences for token in sentence["tokens"] if not token.get("p")
    )
    words = {}
    for key, count in counts.items():
        entry = lexicon.word_entry(key)
        entry["countInText"] = count
        words[key] = entry
    document = {
        "schemaVersion": 1,
        "textId": "chunk",
        "title": "chunk",
        "script": "mixed",
        "createdAt": "1970-01-01",
        "stats": {
            "wordCount": sum(counts.values()),
            "uniqueWords": len(counts),
            "hskCoverage": {},
        },
        "paragraphs": [{"sentences": sentences}],
        "words": words,
    }
    return [f"Schema: {error}" for error in validate_text_file(document)]


def validate(work_dir: Path, number: int) -> dict:
    manifest = _load_manifest(work_dir)
    chunk = next((item for item in manifest["chunks"] if item["number"] == number), None)
    if chunk is None:
        raise SkillError(f"Chunk {number} does not exist.")
    if chunk["status"] != "pending":
        return {"chunk": number, "status": chunk["status"], "errors": [], "note": "already final"}

    output_path = _chunk_path(work_dir, number, "output")
    errors: list[str]
    if not output_path.is_file():
        raise SkillError(f"Write the chunk output to {output_path} before validating.")
    try:
        output = _read_json(output_path)
    except json.JSONDecodeError as error:
        accepted, errors = [], [f"Output is not valid JSON: {error}"]
    else:
        lexicon = _lexicon(manifest)
        chunk_input = _read_json(_chunk_path(work_dir, number, "input"))
        filled, draft_errors = _with_draft_tokens(work_dir, number, output, chunk_input)
        accepted, errors = check_chunk_output(
            chunk_input,
            filled,
            lexicon,
            (work_dir / "source.txt").read_text(encoding="utf-8"),
            _glossary(manifest, lexicon),
        )
        errors = draft_errors + errors

    if not errors:
        _write_json(_chunk_path(work_dir, number, "result"), accepted)
        chunk["status"] = "done"
        chunk["errors"] = []
    else:
        chunk["attempts"] += 1
        chunk["errors"] = errors
        if chunk["attempts"] > manifest["retries"]:
            chunk["status"] = "fallback"
    _save_manifest(work_dir, manifest)
    return {
        "chunk": number,
        "status": chunk["status"] if chunk["status"] != "pending" else "retry",
        "attemptsUsed": chunk["attempts"],
        "retriesRemaining": max(0, manifest["retries"] - chunk["attempts"])
        if chunk["status"] == "pending"
        else 0,
        "errors": errors,
    }


# ---------------------------------------------------------------------------
# quiz

QUIZ_FILE = "quiz.json"
QUIZ_RESULT_FILE = "quiz.result.json"
QUIZ_GUIDANCE = "reference/quiz-guidance.md"
HSK_LEVELS = ("1", "2", "3", "4", "5", "6", "7-9")
QUIZ_LEVEL_COVERAGE = 0.9
QUIZ_IDEAS = (2, 4)
QUIZ_KEY_WORDS = (2, 3)
QUIZ_KIND_COUNT = (1, 2)
QUIZ_COPY_LENGTH = 12
QUIZ_LONG_OPTION_RATIO = 1.5
_LETTERS = "ABCD"
_LATIN_RUN = re.compile(r"[A-Za-z]+")
_ALL_OR_NONE = re.compile(r"以上(?:都|皆|均|全)|(?:都|皆|均)不?(?:对|對|是|正确|正確)$|皆非")
_EDGE_PUNCTUATION = "。，、！？；：“”「」『』\"'.,!?;: "


def quiz_level(counts: dict[str, int], levels: dict[str, str | None]) -> str:
    """The lowest HSK level whose words, with all lower levels, make up at least 90% of the
    word tokens that have an HSK level. Words outside HSK (mostly names) are ignored."""
    by_level = Counter()
    for key, count in counts.items():
        level = levels.get(key)
        if level in HSK_LEVELS:
            by_level[level] += count
    total = sum(by_level.values())
    covered = 0
    for level in HSK_LEVELS:
        covered += by_level[level]
        if total and covered / total >= QUIZ_LEVEL_COVERAGE:
            return f"HSK{level}"
    return "HSK7-9"


def _quiz_state(manifest: dict) -> dict:
    return manifest.setdefault("quiz", {"status": "pending", "attempts": 0, "errors": []})


def _final_word_counts(work_dir: Path, manifest: dict, lexicon: Lexicon) -> Counter:
    """Word keys of the finished chunks, counted as assemble counts them."""
    counts: Counter = Counter()
    for chunk in manifest["chunks"]:
        if chunk["status"] == "done":
            for item in _read_json(_chunk_path(work_dir, chunk["number"], "result")):
                for token in item["tokens"]:
                    if not token.get("p"):
                        counts[lexicon.key(token["t"], token.get("py"))] += 1
        else:
            for item in _read_json(_chunk_path(work_dir, chunk["number"], "local")):
                for token in item["tokens"]:
                    if not token.get("p"):
                        counts[lexicon.annotate(token["t"])["k"]] += 1
    return counts


def quiz_info(work_dir: Path) -> dict:
    """What Claude needs to write the quiz: level, script, and where to read and write."""
    manifest = _load_manifest(work_dir)
    pending = [chunk["number"] for chunk in manifest["chunks"] if chunk["status"] == "pending"]
    if pending:
        raise SkillError(f"Chunks still pending: {pending}. Finish them before the quiz.")
    lexicon = _lexicon(manifest)
    state = _quiz_state(manifest)
    source = (work_dir / "source.txt").read_text(encoding="utf-8")
    return {
        "level": quiz_level(_final_word_counts(work_dir, manifest, lexicon), lexicon.hsk_levels),
        "script": manifest["script"],
        "source": str(work_dir / "source.txt"),
        "sourceCharacters": len(source),
        "output": str(work_dir / QUIZ_FILE),
        "status": state["status"],
        "attempts": state["attempts"],
        "lastErrors": state["errors"],
        "guidance": QUIZ_GUIDANCE,
    }


def _wrong_script(text: str, script: str, source: str) -> list[str]:
    """Characters that belong to the other script and that the text itself never uses."""
    if script == "mixed":
        return []
    convert = canonical_simplified if script == "simp" else canonical_traditional
    return sorted(
        {char for char in text if convert(char) != char and char not in source}
    )


def _copied_span(text: str, source: str) -> str | None:
    compact = re.sub(r"\s+", "", text)
    for start in range(len(compact) - QUIZ_COPY_LENGTH + 1):
        span = compact[start : start + QUIZ_COPY_LENGTH]
        if span in source:
            return span
    return None


def check_quiz(quiz: Any, source: str, script: str) -> tuple[list[str], list[str]]:
    """Return (errors, warnings) for the quiz Claude wrote (plan and questions, no level)."""
    if not isinstance(quiz, dict) or set(quiz) != {"plan", "questions"}:
        return ["quiz.json must be an object with exactly plan and questions."], []
    errors: list[str] = []
    warnings: list[str] = []
    compact_source = re.sub(r"\s+", "", source)

    plan = quiz["plan"]
    key_words: list[str] = []
    if not isinstance(plan, dict) or set(plan) != {"ideas", "keyWords"}:
        errors.append("plan must be an object with exactly ideas and keyWords.")
    else:
        for field, (low, high) in (("ideas", QUIZ_IDEAS), ("keyWords", QUIZ_KEY_WORDS)):
            items = plan[field]
            if (
                not isinstance(items, list)
                or not low <= len(items) <= high
                or not all(isinstance(item, str) and item.strip() for item in items)
            ):
                errors.append(f"plan.{field} must list {low} to {high} non-empty strings.")
            elif field == "keyWords":
                key_words = [item.strip() for item in items]
                missing = [word for word in key_words if word not in source]
                if missing:
                    errors.append(
                        "plan.keyWords must be written as they appear in the text; not found: "
                        + ", ".join(missing)
                    )

    structural = quiz_errors({"level": "-", "questions": quiz["questions"]})
    if structural:
        return errors + structural, warnings
    questions: list[dict] = quiz["questions"]

    kinds = Counter(question["kind"] for question in questions)
    low, high = QUIZ_KIND_COUNT
    for kind in QUIZ_KINDS:
        if not low <= kinds[kind] <= high:
            errors.append(f"The quiz has {kinds[kind]} {kind} questions; it needs {low} to {high}.")
    if len({question["answer"] for question in questions}) == 1:
        errors.append(
            f"Every correct answer is {_LETTERS[questions[0]['answer']]}; vary its position."
        )

    for number, question in enumerate(questions, start=1):
        where = f"Question {number}"
        stem = question["q"]
        options = question["options"]
        correct = options[question["answer"]].strip(_EDGE_PUNCTUATION)
        for label, text in (("question", stem), *zip(_LETTERS, options)):
            part = where if label == "question" else f"{where} option {label}"
            if not contains_han(text):
                errors.append(f"{part} has no Chinese; write it in Chinese.")
            latin = [run for run in _LATIN_RUN.findall(text) if run not in source]
            if latin:
                errors.append(
                    f"{part} has Latin text the source doesn't use ({', '.join(latin)}); "
                    "write it in Chinese."
                )
            wrong = _wrong_script(text, script, source)
            if wrong:
                other = "traditional" if script == "simp" else "simplified"
                errors.append(
                    f"{part} uses {other} characters ({''.join(wrong)}); "
                    f"write it in the text's script ({script})."
                )
            copied = _copied_span(text, compact_source)
            if copied:
                warnings.append(
                    f"{part} copies 「{copied}」 from the text; a reader skimming for keywords "
                    "could match it. Reword it unless that is intended."
                )
        for label, option in zip(_LETTERS, options):
            if _ALL_OR_NONE.search(option.strip(_EDGE_PUNCTUATION)):
                errors.append(f"{where} option {label} is an all/none-of-the-above option.")
        if len(correct) >= 2:
            if correct in stem:
                errors.append(f"{where} contains its own correct option in the question.")
            others = [n for n, other in enumerate(questions, start=1)
                      if n != number and correct in other["q"]]
            if others:
                errors.append(
                    f"{where}'s correct option appears in question {others[0]}; "
                    "no question may give away another's answer."
                )
        if question["kind"] == "vocabulary" and key_words and not any(
            word in stem for word in key_words
        ):
            errors.append(f"{where} is a vocabulary question but names none of plan.keyWords.")
        longest_other = max(
            len(option) for n, option in enumerate(options) if n != question["answer"]
        )
        if len(options[question["answer"]]) > QUIZ_LONG_OPTION_RATIO * longest_other:
            warnings.append(
                f"{where}'s correct option is much longer than the others; keep options "
                "similar in length."
            )
    return errors, warnings


def quiz_check(work_dir: Path) -> dict:
    manifest = _load_manifest(work_dir)
    state = _quiz_state(manifest)
    path = work_dir / QUIZ_FILE
    if not path.is_file():
        raise SkillError(f"Write the quiz to {path} before checking it.")
    warnings: list[str] = []
    try:
        quiz = _read_json(path)
    except json.JSONDecodeError as error:
        errors = [f"quiz.json is not valid JSON: {error}"]
    else:
        source = (work_dir / "source.txt").read_text(encoding="utf-8")
        errors, warnings = check_quiz(quiz, source, manifest["script"])

    result_path = work_dir / QUIZ_RESULT_FILE
    if not errors:
        _write_json(result_path, quiz)
        state.update(status="done", attempts=0, errors=[], warnings=warnings)
    else:
        result_path.unlink(missing_ok=True)
        state["attempts"] += 1
        state.update(errors=errors, warnings=warnings)
        state["status"] = "failed" if state["attempts"] > manifest["retries"] else "pending"
    _save_manifest(work_dir, manifest)
    return {
        "status": "retry" if state["status"] == "pending" else state["status"],
        "attemptsUsed": state["attempts"],
        "retriesRemaining": max(0, manifest["retries"] - state["attempts"])
        if state["status"] == "pending"
        else 0,
        "errors": errors,
        "warnings": warnings,
    }


def _quiz_review(quiz: dict) -> list[dict]:
    return [
        {
            "kind": question["kind"],
            "q": question["q"],
            "options": [f"{_LETTERS[n]}. {option}" for n, option in enumerate(question["options"])],
            "answer": _LETTERS[question["answer"]],
        }
        for question in quiz["questions"]
    ]


# ---------------------------------------------------------------------------
# assemble


def assemble(work_dir: Path, *, overwrite: bool = False, no_quiz: bool = False) -> dict:
    from .cli import write_outputs

    manifest = _load_manifest(work_dir)
    pending = [chunk["number"] for chunk in manifest["chunks"] if chunk["status"] == "pending"]
    if pending:
        raise SkillError(f"Chunks still pending: {pending}. Annotate and validate them first.")
    quiz_state = _quiz_state(manifest)
    quiz = None
    if not no_quiz:
        if quiz_state["status"] != "done" or not (work_dir / QUIZ_RESULT_FILE).is_file():
            raise SkillError(
                f"The quiz is {quiz_state['status']}. Write and check it with quiz.py, "
                "or pass --no-quiz to assemble without one."
            )
        quiz = _read_json(work_dir / QUIZ_RESULT_FILE)

    queue: list[tuple[dict, bool]] = []
    failures: list[str] = []
    fallback_chunks = []
    for chunk in manifest["chunks"]:
        number = chunk["number"]
        if chunk["status"] == "done":
            queue.extend((item, False) for item in _read_json(_chunk_path(work_dir, number, "result")))
        else:
            fallback_chunks.append(number)
            failures.extend(f"chunk {number}: {error}" for error in chunk["errors"])
            queue.extend((item, True) for item in _read_json(_chunk_path(work_dir, number, "local")))

    position = 0
    lexicon = _lexicon(manifest)
    # key -> one record per word token (its source, gloss and evidence), for the words map
    # and the report
    records: dict[str, list[dict]] = {}

    def annotate(sentence: str) -> tuple[str, list[dict], dict]:
        nonlocal position
        if position >= len(queue):
            raise SkillError("Work files have fewer sentences than the source.")
        item, fallback = queue[position]
        position += 1
        if "".join(token["t"] for token in item["tokens"]) != sentence:
            raise SkillError(f"Stored annotation for {item['id']} does not match the source.")
        tokens = []
        for stored in item["tokens"]:
            # Each word token keeps the source of its own gloss (validated per chunk).
            token = dict(stored)
            if not token.get("p"):
                # Keys are rebuilt with the current lexicon, so a work directory prepared or
                # partly validated by an older version (OpenCC-only keys: 接著) does not split
                # one word across two keys. Validation keyed by pinyin; local annotation not.
                if fallback:
                    token = lexicon.annotate(token["t"])
                else:
                    token["k"] = lexicon.key(token["t"], token.get("py"))
                if token.get("defSource") not in DEF_SOURCES:
                    # A chunk that fell back to local annotation: CC-CEDICT or nothing.
                    for field in ("defSource", "basis", "glossary", "inContext"):
                        token.pop(field, None)
                    usable = token["k"] in lexicon and token.get("def") != UNAVAILABLE
                    token["defSource"] = "dictionary" if usable else "unknown"
                records.setdefault(token["k"], []).append(
                    {"t": token["t"], "def": token["def"], "source": token["defSource"],
                     "basis": token.get("basis"), "glossary": token.get("glossary"),
                     "inContext": token.get("inContext"), "sentenceId": item["id"]}
                )
            tokens.append(token)
        return item["translation"], tokens, {"fallback": fallback}

    source = (work_dir / "source.txt").read_text(encoding="utf-8")
    data, normalized, report = build_text_file(
        source=source,
        title=manifest["title"],
        script_option=manifest["scriptOption"],
        annotate=annotate,
        lexicon=lexicon,
    )
    if position != len(queue):
        raise SkillError("Work files have more sentences than the source.")
    if data["textId"] != manifest["textId"]:
        raise SkillError("Work directory source does not match its manifest.")

    review = _apply_provenance(data["words"], lexicon, records)
    report.update(review)
    if quiz is not None:
        level = quiz_level(
            {key: entry["countInText"] for key, entry in data["words"].items()},
            {key: entry["hsk"] for key, entry in data["words"].items()},
        )
        data["quiz"] = {"level": level, "questions": quiz["questions"]}
        report["quiz"] = {
            "level": level,
            "plan": quiz["plan"],
            "questions": _quiz_review(quiz),
            "warnings": quiz_state.get("warnings", []),
        }
    else:
        report["quiz"] = None

    report.update(
        {
            "mode": "skill",
            "chunkSize": manifest["chunkSize"],
            "chunkCount": len(manifest["chunks"]),
            "chunksFallbackToLocal": fallback_chunks,
            "chunkRetryAttempts": sum(
                chunk["attempts"] for chunk in manifest["chunks"] if chunk["status"] == "done"
            ),
            "validationFailures": failures,
        }
    )
    errors = validate_text_file(data)
    if errors:
        raise SkillError("Generated JSON failed schema-v1 validation: " + " ".join(errors))
    json_path, source_path, report_path = write_outputs(
        Path(manifest["outputDir"]), data["textId"], data, normalized, report, overwrite
    )
    return {
        "json": str(json_path),
        "source": str(source_path),
        "report": str(report_path),
        "title": manifest["title"],
        "sentenceCount": report["sentencesProcessed"],
        "chunkCount": len(manifest["chunks"]),
        "chunksFallbackToLocal": fallback_chunks,
        "unmatchedDictionaryWords": report["unmatchedDictionaryWords"],
        "unmatchedHskWords": report["unmatchedHskWords"],
        "definitionSources": report["definitionSources"],
        "identifiedReferents": [
            {"word": item["word"], "def": item["def"]} for item in report["identifiedReferents"]
        ],
        "contextualGlosses": [
            {"word": item["word"], "def": item["def"], "basis": item["basis"]["kind"]}
            for item in report["contextualGlosses"]
        ],
        "glossaryTerms": [
            {"word": item["word"], "def": item["def"], "file": item["file"]}
            for item in report["glossaryTerms"]
        ],
        "unknownDefinitions": [item["word"] for item in report["unknownDefinitions"]],
        "inContextGlosses": [
            {"word": item["word"], "dictionaryDef": item["dictionaryDef"], "def": item["def"]}
            for item in report["inContextGlosses"]
        ],
        "quiz": report["quiz"],
    }


def _group(records: list[dict], key: str, fields: tuple[str, ...]) -> list[dict]:
    """Occurrences with the same gloss and evidence, as one review item with their sentences."""
    grouped: dict[str, dict] = {}
    for record in records:
        evidence = {field: record[field] for field in fields}
        signature = json.dumps([record["def"], evidence], ensure_ascii=False, sort_keys=True)
        group = grouped.setdefault(
            signature,
            {"word": key, "t": record["t"], "def": record["def"],
             **({"basis": dict(evidence["basis"])} if "basis" in evidence else {}),
             **(dict(evidence["glossary"]) if "glossary" in evidence else {}),
             "sentenceIds": []},
        )
        if record["sentenceId"] not in group["sentenceIds"]:
            group["sentenceIds"].append(record["sentenceId"])
    return list(grouped.values())


def _apply_provenance(
    words: dict[str, dict], lexicon: Lexicon, records: dict[str, list[dict]]
) -> dict:
    """Add a word-level defSource to each entry and build the report's review lists.

    Each token already carries the source of its own gloss. The entry's source describes its
    def: "dictionary" for a word in CC-CEDICT (its def is the dictionary field, even when
    some occurrences are glossed from a glossary override), otherwise "glossary" when any
    occurrence has a glossary gloss, "contextual" when any has a contextual one, and
    "unknown" otherwise. A missing word's entry keeps the placeholder def, so a gloss
    written for this text is never shown as a dictionary fact.

    definitionSources counts words by the sources their tokens use; a word glossed from
    the glossary in one sentence and from CC-CEDICT in another counts under both.
    """
    counts: Counter[str] = Counter()
    glosses: list[dict] = []
    terms: list[dict] = []
    unknown: list[dict] = []
    in_context: list[dict] = []
    for key in sorted(words):
        entry = words[key]
        by_source: dict[str, list[dict]] = {}
        for record in records.get(key, []):
            by_source.setdefault(record["source"], []).append(record)
        for field in ("defSource", "basis", "glossary"):
            entry.pop(field, None)
        if key in lexicon:
            entry["defSource"] = "dictionary"
        elif "glossary" in by_source:
            entry["defSource"] = "glossary"
            entry["glossary"] = dict(by_source["glossary"][0]["glossary"])
        elif "contextual" in by_source:
            entry["defSource"] = "contextual"
            entry["basis"] = dict(by_source["contextual"][0]["basis"])
        else:
            entry["defSource"] = "unknown"
        if entry["defSource"] != "dictionary":
            entry["def"] = UNAVAILABLE
        for source in by_source:
            counts[source] += 1
        terms.extend(_group(by_source.get("glossary", []), key, ("glossary",)))
        in_context.extend(_in_context_group(records.get(key, []), key))
        glosses.extend(_group(by_source.get("contextual", []), key, ("basis",)))
        if "unknown" in by_source:
            unknown.append(
                {"word": key, "sentenceIds": list(dict.fromkeys(
                    record["sentenceId"] for record in by_source["unknown"]
                ))}
            )
    # Identifications of real people or organizations are the riskiest glosses: listed apart.
    referents = [item for item in glosses if item["basis"]["kind"] == "identified_referent"]
    return {
        "definitionSources": {source: counts[source] for source in DEF_SOURCES},
        "identifiedReferents": referents,
        "contextualGlosses": [item for item in glosses if item not in referents],
        "glossaryTerms": terms,
        "unknownDefinitions": unknown,
        "inContextGlosses": in_context,
    }


def _in_context_group(records: list[dict], key: str) -> list[dict]:
    """A dictionary word's inContext senses, one review item per sense and evidence."""
    grouped: dict[str, dict] = {}
    for record in records:
        sense = record.get("inContext")
        if not sense:
            continue
        signature = json.dumps([record["def"], sense], ensure_ascii=False, sort_keys=True)
        group = grouped.setdefault(
            signature,
            {"word": key, "t": record["t"], "dictionaryDef": record["def"], "def": sense["def"],
             "basis": dict(sense["basis"]), "sentenceIds": []},
        )
        if record["sentenceId"] not in group["sentenceIds"]:
            group["sentenceIds"].append(record["sentenceId"])
    return list(grouped.values())


# ---------------------------------------------------------------------------
# CLI


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="zh-preprocessor skill",
        description="Chunked work-file pipeline used by the zh-reader-annotate Claude skill.",
    )
    commands = parser.add_subparsers(dest="command", required=True)

    prep = commands.add_parser("prepare", help="Segment a text and write chunk work files.")
    prep.add_argument("input", type=Path)
    prep.add_argument("--title")
    prep.add_argument("--script", choices=("auto", "simp", "trad"), default="auto")
    prep.add_argument("--out", type=Path, default=DEFAULT_OUTPUT_DIR)
    prep.add_argument("--work-root", type=Path, default=DEFAULT_WORK_ROOT)
    prep.add_argument("--chunk-size", type=int, default=DEFAULT_CHUNK_SIZE)
    prep.add_argument("--retries", type=int, default=DEFAULT_RETRIES)
    prep.add_argument("--data-dir", type=Path, default=DATA_DIR)
    prep.add_argument("--cedict", type=Path)
    prep.add_argument("--hsk", type=Path)
    prep.add_argument(
        "--glossary", type=Path, action="append", default=[], dest="glossaries",
        help="Domain glossary TSV (repeatable). Its term/override rows gloss tokens.",
    )

    nxt = commands.add_parser("next", help="Show the next pending chunk.")
    nxt.add_argument("work_dir", type=Path)

    drf = commands.add_parser("draft", help="Write a pre-filled annotation for one chunk.")
    drf.add_argument("work_dir", type=Path)
    drf.add_argument("chunk", type=int)

    val = commands.add_parser("validate", help="Validate Claude's output for one chunk.")
    val.add_argument("work_dir", type=Path)
    val.add_argument("chunk", type=int)

    qz = commands.add_parser("quiz", help="Show what the quiz needs, or check the written quiz.")
    qz.add_argument("work_dir", type=Path)
    qz.add_argument("--check", action="store_true", help="Validate quiz.json.")

    asm = commands.add_parser("assemble", help="Merge chunks and write the three outputs.")
    asm.add_argument("work_dir", type=Path)
    asm.add_argument("--overwrite", action="store_true")
    asm.add_argument("--no-quiz", action="store_true", help="Assemble without a quiz.")
    return parser


def main(argv: list[str] | None = None) -> int:
    options = _parser().parse_args(sys.argv[1:] if argv is None else argv)
    try:
        if options.command == "prepare":
            result = prepare(
                options.input,
                title=options.title,
                script=options.script,
                output_dir=options.out,
                work_root=options.work_root,
                chunk_size=options.chunk_size,
                retries=options.retries,
                cedict=options.cedict,
                hsk=options.hsk,
                data_dir=options.data_dir,
                glossaries=options.glossaries,
            )
            exit_code = 0
        elif options.command == "next":
            result = next_chunk(options.work_dir.expanduser())
            exit_code = 0
        elif options.command == "draft":
            result = draft(options.work_dir.expanduser(), options.chunk)
            exit_code = 0
        elif options.command == "validate":
            result = validate(options.work_dir.expanduser(), options.chunk)
            exit_code = 1 if result["status"] == "retry" else 0
        elif options.command == "quiz":
            if options.check:
                result = quiz_check(options.work_dir.expanduser())
                exit_code = 1 if result["status"] == "retry" else 0
            else:
                result = quiz_info(options.work_dir.expanduser())
                exit_code = 0
        else:
            result = assemble(
                options.work_dir.expanduser(), overwrite=options.overwrite, no_quiz=options.no_quiz
            )
            exit_code = 0
    except (SkillError, OSError, UnicodeError, ValueError) as error:
        print(f"Error: {error}", file=sys.stderr)
        return 2
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return exit_code
