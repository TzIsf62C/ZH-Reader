# PRD: Comprehension Quiz

| | |
|---|---|
| **Status** | Complete |
| **Owner** | ZH Reader maintainer |
| **Last updated** | 2026-12-15 |

## 1. Overview

### Goal

While annotating a text, the annotation skill also writes 3–5 multiple-choice reading comprehension questions in Chinese. The reader offers the quiz at the end of the text and shows the latest score in the library.

### Non-goals

- Quizzes from the API mode or local mode of `zh-preprocessor`. Their files have no quiz, and the reader hides Take Quiz for them.
- Tappable (annotated) words in the quiz. The quiz text is plain Chinese.
- Explanations or English translations of questions.

### Decisions

| Topic | Decision |
|---|---|
| Pipelines | Only the in-session skill (`zh-reader-annotate`) writes a quiz. |
| Reader level | Derived from the text's HSK makeup (see 3.2). |
| Required | `assemble.py` refuses without a valid quiz unless run with `--no-quiz`. |
| Take Quiz on a finished text | Shows the "Count it again?" dialog; Count again and Don't count both go on to the quiz. |
| Scores | Retakes allowed. Every completed attempt is saved; the library shows the latest. A quiz left partway is not saved. |
| Feedback | After a click, the choice is marked right or wrong and the correct option is highlighted. |
| Undo last finish | Undoes the finish only; quiz attempts are kept. |

## 2. Output format (schema-v1 addendum)

An optional top-level `quiz` field. It does not change `textId`. Readers that don't know it ignore it.

```json
"quiz": {
  "level": "HSK4",
  "questions": [
    {"kind": "main_idea", "q": "作者认为……？",
     "options": ["……", "……", "……", "……"], "answer": 2}
  ]
}
```

- `level`: the reader level the wording targets, e.g. `HSK3` or `HSK7-9`.
- `questions`: 3–5 items.
  - `kind`: `main_idea`, `inference` or `vocabulary`.
  - `q`: the question stem.
  - `options`: exactly 4 non-empty, distinct strings, shown as A–D.
  - `answer`: index of the correct option, 0–3.
- The question text uses the text's script (simplified or traditional).

The skill's planning notes (central ideas and key words) go into `report.json`, not the reader file.

## 3. Annotation skill

### 3.1 Workflow

A new step after all chunks are validated, before assembly:

1. `quiz.py "<workDir>"` prints the reader level, the script, the source text path and the output path (`<workDir>/quiz.json`).
2. Claude reads the whole source text, identifies 2–4 central ideas and 2–3 key words, and writes `quiz.json`: `{"plan": {"ideas": [...], "keyWords": [...]}, "questions": [...]}`.
3. `quiz.py "<workDir>" --check` validates it. Up to 2 retries, as for chunks. If it still fails, Claude reports this and asks the user whether to assemble with `--no-quiz`.
4. `assemble.py` adds the quiz to the reader file and the plan and questions (with answers) to the report. The final report lists each question and its answer for review.

`SKILL.md` safety rule 3 adds `quiz.py` to the scripts and `quiz.json` to the files Claude may write. The writing guidance lives in `reference/quiz-guidance.md` (section 5), with the level filled in from `quiz.py`.

### 3.2 Reader level

The lowest HSK level L at which words of level ≤ L make up at least 90% of the word tokens that have an HSK level (words outside HSK, mostly names, are ignored). If 90% is never reached, the level is 7–9. Computed from the validated chunks with the same HSK data as `hskCoverage`.

### 3.3 Checks (`quiz.py --check`)

Errors:
- `quiz.json` has exactly `plan` and `questions`; `plan.ideas` lists 2–4 strings and `plan.keyWords` 2–3 strings that occur in the text.
- 3–5 questions; each has a valid `kind`, a non-empty `q`, 4 non-empty distinct options and `answer` 0–3.
- Each kind is used 1 or 2 times.
- Every question and option contains Chinese. Latin letters are allowed only where the text has the same letters (names).
- Script: no character that OpenCC converts to the other script, unless the text itself uses that character (台 in a traditional text). `mixed` texts skip this check.
- The correct answer is not in the same position in every question.
- No "all/none of the above" options (以上都…, 以上皆…, 都不对 and similar).
- No question stem contains its own correct option or another question's.
- Every vocabulary question names one of `plan.keyWords`.

Warnings:
- The correct option is more than 1.5 times as long as the longest other option.
- A question or option copies 12 or more consecutive characters from the text.

Semantic quality (tests understanding, plausible distractors, answerable without specifics) is Claude's final self-check, per the guidance.

A passing check copies the quiz to `quiz.result.json`, which assembly reads; a failing check removes it, so a revision that breaks a rule never leaves a stale quiz behind. Quiz state (status, attempts, errors, warnings) is kept in the manifest, with the same retry budget as chunks.

### 3.4 Other changes

- `schema.py` validates an optional `quiz`.
- `assemble.py --no-quiz`.
- Tests: each check rule, assembly with, without and with `--no-quiz`, and the level calculation.

## 4. Reader

### 4.1 Data

- `types.ts`: `Quiz`, `QuizQuestion`; optional `TextFile.quiz`.
- `schema.ts`: a malformed quiz is dropped whole, not an import error, and unknown quiz fields are removed. The reader accepts any number of questions; the 3–5 rule is enforced when the skill writes the file.
- `db.ts`: version 2 adds `quizAttempts` (`++id, textId, takenAt`): text, time, local date, score, total and the option chosen for each question. Existing data is kept on upgrade.
- `db/quiz.ts`: scores and saves a completed attempt (refusing one without an answer per question), and returns the latest attempt per text for the library.
- `backup.ts`: includes `quizAttempts`, still as backup version 1. A backup without the table restores with no attempts; malformed attempt rows are dropped.
- Deleting a text, like undoing a finish, keeps its quiz attempts, as it keeps reading history.

### 4.2 End card

- **Mark as finished**: counts the finish, then returns to the library, which shows a short notice ("Counted 312 words in “…”"). Undo stays on the end card.
- **Take Quiz** (only when the text has a quiz): counts the finish, then opens `/quiz/:textId`.
- Repeat-finish dialog: Cancel, Count again, and (from Take Quiz only) Don't count.

### 4.3 Quiz screen (`/quiz/:textId`)

One question at a time with options A–D. A click locks the options, marks the choice right or wrong (✗ and a dashed outline), highlights the correct option (✓ and an accent outline), and shows Next question. Marks never rely on color alone, so they work in every theme. After the last answer the attempt is saved immediately, and the score and Return to library are shown.

The screen is full-screen like the reader (no bottom navigation). A Quit button returns to the library without saving; it is hidden once the score is shown. The text uses the reader's font and font size.

### 4.4 Library

A quizzed text shows "Quiz 3/5" (latest attempt) in its details row.

### 4.5 Tests

Quiz sanitizing (`schema.test.ts`); saving attempts and latest-score lookup (`db.test.ts`); e2e: finish → quiz → score in library. The simplified and traditional samples carry a quiz.

## 5. Quiz writing guidance

The reader will NOT have the text during the quiz, so this must test understanding, not memory.

**Purpose**
- Test whether the reader understood the text's central ideas, how they connect, and the key vocabulary.
- Do not test details a good reader would reasonably forget: names, dates, numbers, minor examples, order of mentions, or exact wording.

**Before writing, identify:**
1. The 2–4 central ideas a reader must take away.
2. The 2–3 key vocabulary words or phrases the text depends on (words that, if misunderstood, would damage comprehension).

Base every question on one of these.

**Question mix**
- 1–2 questions on the main idea or the author's central claim.
- 1–2 questions on relationships or inference (cause/effect, why something matters, what the author would likely agree with).
- 1–2 vocabulary questions on the key words identified above. Test the meaning the word has in this text. Do not ask where the word appeared. Prefer asking which option best matches the meaning, or put the word in a NEW sentence and ask what it means there, so the reader shows understanding rather than recall.

**Writing rules**
- Each question tests one idea, in plain wording. Avoid trick phrasing, double negatives, and "all/none of the above".
- Because the text is unavailable, make each question self-contained. Give any context the reader needs in the stem, but never put the answer in the stem or in another question.
- Questions must be answerable by someone who understood the text, and not by someone relying on general knowledge. Ask what "the author argues" or "the passage suggests", not what is generally true.
- Keep question wording simpler than the text. Do not let the question language become the barrier. Write for the reader level `quiz.py` prints.
- Exactly one option is clearly correct. It must follow from the text with no extra assumptions.
- Distractors should be plausible, e.g. common misreadings, partial truths, or ideas the text mentions but doesn't claim. Do not make them silly or obviously wrong.
- Keep all options similar in length and grammar. Vary the position of the correct answer.
- No question should depend on another question.

**Final check**
- Could someone answer correctly after only skimming for keywords? If so, rewrite.
- Would a reader who understood the text but forgot the specifics still answer correctly? If not, rewrite.

## 6. Known limits

- The quiz shows in the text's own script even when the reader's script display is switched.
- For a very long text, Claude reads the source in parts to write the quiz, which costs extra plan allowance.
- Re-importing a text with a new quiz keeps its old scores.
- A reader who already knows the topic can answer some questions from background knowledge rather than the text (seen in the step 5 run on a news article).

## 7. Build order

1. Schema and types on both sides, including the reader's quiz sanitizing; samples with a quiz. **Done.**
2. `quiz.py`, checks, assembly, skill docs, Python tests. **Done.**
3. Reader data: database, backup. **Done.**
4. Reader screens: end card, quiz screen, library score. **Done.**
5. End-to-end test and a real run on one text. **Done.** A traditional BBC news article (75 sentences, 4 chunks, no fallback) got an HSK6 quiz of 5 questions that passed its check with no warnings. Taken in the reader: the questions covered the main points and key vocabulary, and the quiz screen and library score worked. They felt easy to a reader who knew the topic.
