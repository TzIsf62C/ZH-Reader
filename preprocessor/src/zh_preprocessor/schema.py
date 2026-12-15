from __future__ import annotations

from typing import Any

SCHEMA_VERSION = 1
WORD_TOKEN_SOURCE = {"claude", "local"}
UNAVAILABLE = "[definition unavailable]"
# Optional definition provenance (schema-v1 addendum, written by the skill). Each word token
# can carry the source of its own gloss, since occurrences of one word can differ (an override
# glossed from the glossary in one sentence and from CC-CEDICT in another). The word entry
# carries a word-level source for its def. The reader shows the token's source, falls back to
# the entry's, and to its plain display when both are absent.
DEF_SOURCES = ("dictionary", "contextual", "glossary", "unknown")
BASIS_KINDS = ("components", "transparent_compound", "sentence_context", "identified_referent")
# A dictionary token may also carry inContext: {"def", "basis"}, a sense the text uses that its
# CC-CEDICT senses lack (大汉 as a car model). Its def stays the dictionary gloss. Only evidence
# from the text supports it, and it never identifies a person.
IN_CONTEXT_BASIS_KINDS = ("sentence_context",)
IN_CONTEXT_FIELDS = ("def", "basis")
# Optional comprehension quiz (schema-v1 addendum, written by the skill): 3-5 multiple-choice
# questions in the text's script. The skill's quiz check adds the content rules (script, mix
# of kinds, answer positions); this checks only the structure.
QUIZ_KINDS = ("main_idea", "inference", "vocabulary")
QUIZ_MIN_QUESTIONS = 3
QUIZ_MAX_QUESTIONS = 5
QUIZ_OPTION_COUNT = 4
QUIZ_QUESTION_FIELDS = ("kind", "q", "options", "answer")


def _provenance_errors(key: str, entry: dict) -> list[str]:
    if "defSource" not in entry:
        extra = [field for field in ("basis", "glossary") if field in entry]
        return [f'Word entry "{key}" has a {extra[0]} without defSource.'] if extra else []
    source = entry["defSource"]
    if source not in DEF_SOURCES:
        return [f'Word entry "{key}" has an invalid defSource.']
    errors = []
    if source != "contextual" and "basis" in entry:
        errors.append(f'Word entry "{key}" has a basis but is not contextual.')
    if source != "glossary" and "glossary" in entry:
        errors.append(f'Word entry "{key}" has a glossary marker but is not glossary.')
    if source in ("unknown", "contextual", "glossary") and entry["def"] != UNAVAILABLE:
        # The entry def is the dictionary field; contextual and glossary glosses live on
        # the tokens only.
        errors.append(f'{source.capitalize()} word entry "{key}" must keep the def "{UNAVAILABLE}".')
    if source == "contextual" and not _basis_ok(entry.get("basis")):
        errors.append(f'Contextual word entry "{key}" has a missing or invalid basis.')
    if source == "glossary" and not _marker_ok(entry.get("glossary")):
        errors.append(f'Glossary word entry "{key}" has a missing or invalid glossary marker.')
    return errors


def _marker_ok(marker: Any) -> bool:
    return isinstance(marker, dict) and all(
        isinstance(marker.get(field), str) and marker[field].strip() for field in ("file", "source")
    )


def _basis_ok(basis: Any) -> bool:
    return (
        isinstance(basis, dict)
        and basis.get("kind") in BASIS_KINDS
        and isinstance(basis.get("note"), str)
        and bool(basis["note"].strip())
    )


def in_context_ok(value: Any) -> bool:
    """True for a well-formed inContext object (the skill's validator checks its evidence)."""
    return (
        isinstance(value, dict)
        and set(value) == set(IN_CONTEXT_FIELDS)
        and isinstance(value["def"], str)
        and bool(value["def"].strip())
        and value["def"] != UNAVAILABLE
        and _basis_ok(value["basis"])
        and value["basis"]["kind"] in IN_CONTEXT_BASIS_KINDS
    )


def _token_provenance_errors(token: dict, where: str) -> list[str]:
    """Rules for a word token's own provenance; its def is the gloss written for it."""
    errors = []
    if "inContext" in token:
        if token.get("defSource") != "dictionary":
            errors.append(f"{where} has an inContext sense but is not dictionary.")
        elif not in_context_ok(token["inContext"]):
            errors.append(f"{where} has a malformed inContext sense.")
    return errors + _source_errors(token, where)


def _source_errors(token: dict, where: str) -> list[str]:
    if "defSource" not in token:
        extra = [field for field in ("basis", "glossary") if field in token]
        return [f"{where} has a {extra[0]} without defSource."] if extra else []
    source = token["defSource"]
    if source not in DEF_SOURCES:
        return [f"{where} has an invalid defSource."]
    errors = []
    if source != "contextual" and "basis" in token:
        errors.append(f"{where} has a basis but is not contextual.")
    if source != "glossary" and "glossary" in token:
        errors.append(f"{where} has a glossary marker but is not glossary.")
    if source == "unknown" and token.get("def") != UNAVAILABLE:
        errors.append(f'{where} is unknown, so its def must be "{UNAVAILABLE}".')
    if source != "unknown" and token.get("def") == UNAVAILABLE:
        errors.append(f"{where} is {source} but has no definition.")
    if source == "contextual" and not _basis_ok(token.get("basis")):
        errors.append(f"{where} is contextual but has a missing or invalid basis.")
    if source == "glossary" and not _marker_ok(token.get("glossary")):
        errors.append(f"{where} is glossary but has a missing or invalid glossary marker.")
    return errors


def _nonempty(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip())


def quiz_errors(quiz: Any) -> list[str]:
    """Structural errors in a quiz object; an empty list when it is well formed."""
    if not isinstance(quiz, dict) or set(quiz) != {"level", "questions"}:
        return ["The quiz must be an object with exactly level and questions."]
    errors = []
    if not _nonempty(quiz["level"]):
        errors.append("The quiz has a missing or empty level.")
    questions = quiz["questions"]
    if not isinstance(questions, list):
        return errors + ["The quiz questions must be a list."]
    if not QUIZ_MIN_QUESTIONS <= len(questions) <= QUIZ_MAX_QUESTIONS:
        errors.append(
            f"The quiz has {len(questions)} questions; it needs "
            f"{QUIZ_MIN_QUESTIONS} to {QUIZ_MAX_QUESTIONS}."
        )
    for number, question in enumerate(questions, start=1):
        where = f"Quiz question {number}"
        if not isinstance(question, dict) or set(question) != set(QUIZ_QUESTION_FIELDS):
            errors.append(f"{where} must have exactly {', '.join(QUIZ_QUESTION_FIELDS)}.")
            continue
        if question["kind"] not in QUIZ_KINDS:
            errors.append(f"{where} has an invalid kind (expected {', '.join(QUIZ_KINDS)}).")
        if not _nonempty(question["q"]):
            errors.append(f"{where} has an empty question.")
        options = question["options"]
        if (
            not isinstance(options, list)
            or len(options) != QUIZ_OPTION_COUNT
            or not all(_nonempty(option) for option in options)
        ):
            errors.append(f"{where} needs exactly {QUIZ_OPTION_COUNT} non-empty options.")
        elif len({option.strip() for option in options}) != len(options):
            errors.append(f"{where} has duplicate options.")
        answer = question["answer"]
        if isinstance(answer, bool) or not isinstance(answer, int) or not 0 <= answer < QUIZ_OPTION_COUNT:
            errors.append(f"{where} has an invalid answer (expected 0 to {QUIZ_OPTION_COUNT - 1}).")
    return errors


def validate_text_file(data: Any) -> list[str]:
    errors: list[str] = []
    if not isinstance(data, dict):
        return ["The file is not a text export (expected a JSON object)."]
    if data.get("schemaVersion") != SCHEMA_VERSION:
        errors.append(f"Unsupported schemaVersion: expected {SCHEMA_VERSION}.")
    for field in ("textId", "title", "createdAt"):
        if not isinstance(data.get(field), str) or not data[field]:
            errors.append(f"Missing or invalid {field}.")
    if data.get("script") not in {"simp", "trad", "mixed"}:
        errors.append("Invalid script (expected simp, trad or mixed).")
    if "quiz" in data:
        errors.extend(quiz_errors(data["quiz"]))

    stats = data.get("stats")
    if not isinstance(stats, dict):
        errors.append("Missing stats.")
    elif (
        not isinstance(stats.get("wordCount"), int)
        or not isinstance(stats.get("uniqueWords"), int)
        or not isinstance(stats.get("hskCoverage"), dict)
    ):
        errors.append("Malformed stats.")

    words = data.get("words")
    paragraphs = data.get("paragraphs")
    if not isinstance(words, dict):
        errors.append("Missing words.")
        words = {}
    if not isinstance(paragraphs, list) or not paragraphs:
        errors.append("The text has no paragraphs.")
        return errors

    sentence_ids: set[str] = set()
    observed_counts: dict[str, int] = {}
    token_defs: dict[str, list[Any]] = {}
    token_sources: dict[str, set[str]] = {}
    for paragraph_index, paragraph in enumerate(paragraphs):
        if not isinstance(paragraph, dict) or not isinstance(paragraph.get("sentences"), list):
            errors.append(f"Paragraph {paragraph_index} is malformed.")
            continue
        for sentence in paragraph["sentences"]:
            if (
                not isinstance(sentence, dict)
                or not isinstance(sentence.get("id"), str)
                or not isinstance(sentence.get("tokens"), list)
            ):
                errors.append(f"A sentence in paragraph {paragraph_index} is malformed.")
                continue
            sentence_id = sentence["id"]
            if sentence_id in sentence_ids:
                errors.append(f"Duplicate sentence id {sentence_id}.")
            sentence_ids.add(sentence_id)
            if not isinstance(sentence.get("translation"), str):
                errors.append(f"Sentence {sentence_id} has an invalid translation.")
            for token in sentence["tokens"]:
                if not isinstance(token, dict) or not isinstance(token.get("t"), str) or not token["t"]:
                    errors.append(f"Sentence {sentence_id} has a malformed token.")
                    continue
                if token.get("p") is True:
                    if "k" in token:
                        errors.append(f"Non-word token in {sentence_id} has a vocabulary key.")
                    continue
                key = token.get("k")
                if not isinstance(key, str) or key not in words:
                    errors.append(f'Token "{token["t"]}" in {sentence_id} has no entry in words.')
                    continue
                if not isinstance(token.get("py"), str) or not token["py"]:
                    errors.append(f'Word token "{token["t"]}" in {sentence_id} has no pinyin.')
                if not isinstance(token.get("def"), str) or not token["def"]:
                    errors.append(f'Word token "{token["t"]}" in {sentence_id} has no definition.')
                if token.get("src") not in WORD_TOKEN_SOURCE:
                    errors.append(f'Word token "{token["t"]}" in {sentence_id} has an invalid source.')
                errors.extend(
                    _token_provenance_errors(token, f'Word token "{token["t"]}" in {sentence_id}')
                )
                observed_counts[key] = observed_counts.get(key, 0) + 1
                token_defs.setdefault(key, []).append(token.get("def"))
                if token.get("defSource") in DEF_SOURCES:
                    token_sources.setdefault(key, set()).add(token["defSource"])

    for key, entry in words.items():
        if (
            not isinstance(entry, dict)
            or not isinstance(entry.get("simp"), str)
            or not isinstance(entry.get("trad"), str)
            or not isinstance(entry.get("py"), str)
            or not isinstance(entry.get("def"), str)
            or not isinstance(entry.get("countInText"), int)
            or entry.get("hsk") is not None
            and not isinstance(entry.get("hsk"), str)
        ):
            errors.append(f'Word entry "{key}" is malformed.')
            continue
        errors.extend(_provenance_errors(key, entry))
        if entry.get("defSource") == "unknown" and any(
            definition != UNAVAILABLE for definition in token_defs.get(key, ())
        ):
            errors.append(f'Unknown word "{key}" has a token with a definition.')
        if "dictionary" in token_sources.get(key, ()) and entry.get("defSource") not in (
            None,
            "dictionary",
        ):
            # A dictionary gloss needs the dictionary definition on its word entry.
            errors.append(f'Word "{key}" has a dictionary token but its entry is not dictionary.')
        if entry["countInText"] != observed_counts.get(key, 0):
            errors.append(f'Word entry "{key}" has an incorrect countInText.')
    if set(words) != set(observed_counts):
        errors.append("Word entries do not match the word tokens.")
    if isinstance(stats, dict) and isinstance(stats.get("wordCount"), int):
        if stats["wordCount"] != sum(observed_counts.values()):
            errors.append("stats.wordCount does not match the word tokens.")
    if isinstance(stats, dict) and isinstance(stats.get("uniqueWords"), int):
        if stats["uniqueWords"] != len(observed_counts):
            errors.append("stats.uniqueWords does not match the word entries.")
    return errors
