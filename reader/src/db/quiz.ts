import { localDateString } from '../core/dates.ts'
import type { Quiz, QuizAttempt } from '../core/types.ts'
import { db, type ReaderDB } from './db.ts'

/** The number of questions answered with their correct option. */
export function scoreQuiz(quiz: Quiz, answers: number[]): number {
  return quiz.questions.filter((q, i) => answers[i] === q.answer).length
}

/** Saves a completed attempt: one answer per question. */
export async function saveQuizAttempt(
  textId: string,
  quiz: Quiz,
  answers: number[],
  now: number = Date.now(),
  database: ReaderDB = db,
): Promise<QuizAttempt> {
  if (answers.length !== quiz.questions.length) {
    throw new Error(`Expected ${quiz.questions.length} answers, got ${answers.length}.`)
  }
  const attempt: QuizAttempt = {
    textId,
    takenAt: now,
    date: localDateString(new Date(now)),
    score: scoreQuiz(quiz, answers),
    total: quiz.questions.length,
    answers: [...answers],
  }
  attempt.id = await database.quizAttempts.add(attempt)
  return attempt
}

/** The most recent attempt for each text that has one. Read-only (safe in live queries). */
export async function latestQuizAttempts(database: ReaderDB = db): Promise<Map<string, QuizAttempt>> {
  const latest = new Map<string, QuizAttempt>()
  // takenAt order, then id, so two attempts in the same millisecond keep insertion order.
  const all = (await database.quizAttempts.toArray()).sort(
    (a, b) => a.takenAt - b.takenAt || (a.id ?? 0) - (b.id ?? 0),
  )
  for (const attempt of all) latest.set(attempt.textId, attempt)
  return latest
}

const isInt = (v: unknown): v is number => Number.isInteger(v)

/** A well-formed attempt row, as a backup must hold it. */
export function quizAttemptOk(row: unknown): row is QuizAttempt {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return false
  const r = row as Record<string, unknown>
  return (
    typeof r.textId === 'string' &&
    r.textId !== '' &&
    typeof r.takenAt === 'number' &&
    Number.isFinite(r.takenAt) &&
    typeof r.date === 'string' &&
    isInt(r.total) &&
    (r.total as number) > 0 &&
    isInt(r.score) &&
    (r.score as number) >= 0 &&
    (r.score as number) <= (r.total as number) &&
    Array.isArray(r.answers) &&
    r.answers.length === r.total &&
    r.answers.every(isInt)
  )
}
