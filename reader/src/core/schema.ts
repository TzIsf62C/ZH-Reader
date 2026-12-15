import { UNAVAILABLE } from './definition.ts'
import {
  DEF_SOURCES,
  SUPPORTED_SCHEMA_VERSION,
  type DefSource,
  type QuizKind,
  type TextFile,
} from './types.ts'

export type ValidationResult = { ok: true; data: TextFile } | { ok: false; error: string }

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

export function validateTextFile(raw: unknown): ValidationResult {
  if (!isObj(raw)) return { ok: false, error: 'The file is not a text export (expected a JSON object).' }

  if (raw.schemaVersion !== SUPPORTED_SCHEMA_VERSION) {
    const found = raw.schemaVersion === undefined ? 'missing' : String(raw.schemaVersion)
    return {
      ok: false,
      error: `Unsupported schemaVersion (${found}). This reader supports version ${SUPPORTED_SCHEMA_VERSION}.`,
    }
  }
  if (typeof raw.textId !== 'string' || !raw.textId) return { ok: false, error: 'Missing textId.' }
  if (typeof raw.title !== 'string') return { ok: false, error: 'Missing title.' }
  if (raw.script !== 'simp' && raw.script !== 'trad' && raw.script !== 'mixed') {
    return { ok: false, error: 'Invalid script (expected simp, trad or mixed).' }
  }
  if (!isObj(raw.stats)) return { ok: false, error: 'Missing stats.' }
  if (!isObj(raw.words)) return { ok: false, error: 'Missing words.' }
  if (!Array.isArray(raw.paragraphs) || raw.paragraphs.length === 0) {
    return { ok: false, error: 'The text has no paragraphs.' }
  }

  const words = raw.words
  const seenIds = new Set<string>()
  for (const [pi, para] of raw.paragraphs.entries()) {
    if (!isObj(para) || !Array.isArray(para.sentences)) {
      return { ok: false, error: `Paragraph ${pi} is malformed.` }
    }
    for (const sent of para.sentences) {
      if (!isObj(sent) || typeof sent.id !== 'string' || !Array.isArray(sent.tokens)) {
        return { ok: false, error: `A sentence in paragraph ${pi} is malformed.` }
      }
      if (seenIds.has(sent.id)) return { ok: false, error: `Duplicate sentence id ${sent.id}.` }
      seenIds.add(sent.id)
      if (sent.translation !== undefined && typeof sent.translation !== 'string') {
        return { ok: false, error: `Sentence ${sent.id} has an invalid translation.` }
      }
      for (const tok of sent.tokens) {
        if (!isObj(tok) || typeof tok.t !== 'string' || tok.t === '') {
          return { ok: false, error: `Sentence ${sent.id} has a malformed token.` }
        }
        if (tok.p !== true) {
          if (typeof tok.k !== 'string' || !isObj(words[tok.k])) {
            return { ok: false, error: `Token "${tok.t}" in ${sent.id} has no entry in words.` }
          }
          sanitizeProvenance(tok)
          sanitizeInContext(tok)
        }
      }
    }
  }
  for (const [key, w] of Object.entries(words)) {
    if (!isObj(w) || typeof w.simp !== 'string' || typeof w.countInText !== 'number') {
      return { ok: false, error: `Word entry "${key}" is malformed.` }
    }
  }

  for (const w of Object.values(words)) sanitizeProvenance(w as Record<string, unknown>)
  sanitizeQuiz(raw)

  const data = raw as unknown as TextFile
  for (const para of data.paragraphs) {
    for (const s of para.sentences) s.translation ??= ''
  }
  return { ok: true, data }
}

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''

/**
 * Definition provenance (on word tokens and word entries) is optional display metadata, so it
 * never fails an import. Fields that
 * are malformed, unknown or on the wrong source are dropped; an unrecognized defSource drops
 * all of them, and the word displays as in files without provenance.
 */
export function sanitizeProvenance(w: Record<string, unknown>): void {
  const source = DEF_SOURCES.includes(w.defSource as DefSource) ? (w.defSource as DefSource) : undefined
  if (source === undefined) delete w.defSource
  const basis = w.basis
  if (source !== 'contextual' || !isObj(basis) || !nonEmpty(basis.kind) || !nonEmpty(basis.note)) delete w.basis
  const glossary = w.glossary
  if (source !== 'glossary' || !isObj(glossary) || !nonEmpty(glossary.file) || !nonEmpty(glossary.source)) {
    delete w.glossary
  }
}

/** Basis kinds an inContext sense may have: evidence from the text, never a person's identity. */
const IN_CONTEXT_BASIS_KINDS = ['sentence_context']

/**
 * An inContext sense is kept only on a dictionary token, and only when well formed; otherwise
 * it is dropped and the token shows its dictionary gloss alone.
 */
export function sanitizeInContext(tok: Record<string, unknown>): void {
  const sense = tok.inContext
  if (sense === undefined) return
  const ok =
    tok.defSource === 'dictionary' &&
    isObj(sense) &&
    nonEmpty(sense.def) &&
    sense.def !== UNAVAILABLE &&
    isObj(sense.basis) &&
    IN_CONTEXT_BASIS_KINDS.includes(sense.basis.kind as string) &&
    nonEmpty(sense.basis.note)
  if (!ok) delete tok.inContext
}

const QUIZ_KINDS: readonly QuizKind[] = ['main_idea', 'inference', 'vocabulary']
const QUIZ_OPTION_COUNT = 4

function quizQuestionOk(q: unknown): boolean {
  if (!isObj(q) || !QUIZ_KINDS.includes(q.kind as QuizKind) || !nonEmpty(q.q)) return false
  const options = q.options
  if (!Array.isArray(options) || options.length !== QUIZ_OPTION_COUNT || !options.every(nonEmpty)) {
    return false
  }
  if (new Set(options.map((o: string) => o.trim())).size !== options.length) return false
  return Number.isInteger(q.answer) && (q.answer as number) >= 0 && (q.answer as number) < options.length
}

/**
 * The quiz is optional, so a malformed one never fails an import: the whole quiz is dropped
 * and the text shows no Take Quiz button. Unknown fields are removed.
 */
export function sanitizeQuiz(raw: Record<string, unknown>): void {
  const quiz = raw.quiz
  if (quiz === undefined) return
  const ok =
    isObj(quiz) &&
    nonEmpty(quiz.level) &&
    Array.isArray(quiz.questions) &&
    quiz.questions.length > 0 &&
    quiz.questions.every(quizQuestionOk)
  if (!ok) {
    delete raw.quiz
    return
  }
  raw.quiz = {
    level: quiz.level,
    questions: (quiz.questions as Record<string, unknown>[]).map(({ kind, q, options, answer }) => ({
      kind,
      q,
      options,
      answer,
    })),
  }
}

export function reconstructSentence(tokens: { t: string }[]): string {
  return tokens.map((t) => t.t).join('')
}
