import { useEffect, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { FONT_STACKS } from '../core/themes.ts'
import type { Quiz as QuizData, ScriptKind } from '../core/types.ts'
import { db } from '../db/db.ts'
import { saveQuizAttempt } from '../db/quiz.ts'
import { useSettings } from './hooks.ts'

const LETTERS = 'ABCD'

export default function Quiz() {
  const { textId = '' } = useParams()
  const navigate = useNavigate()
  const [boot, setBoot] = useState<{ title: string; script: ScriptKind; quiz: QuizData } | 'missing' | null>(
    null,
  )

  useEffect(() => {
    let alive = true
    void (async () => {
      const stored = await db.textData.get(textId)
      const quiz = stored?.data.quiz
      if (alive) {
        setBoot(stored && quiz ? { title: stored.data.title, script: stored.data.script, quiz } : 'missing')
      }
    })()
    return () => {
      alive = false
    }
  }, [textId])

  if (boot === 'missing') {
    return (
      <div className="screen">
        <h1>No quiz</h1>
        <p className="muted">This text has no comprehension quiz.</p>
        <button onClick={() => navigate('/')}>Back to library</button>
      </div>
    )
  }
  if (!boot) return null
  return <QuizView key={textId} textId={textId} {...boot} />
}

function QuizView({
  textId,
  title,
  script,
  quiz,
}: {
  textId: string
  title: string
  script: ScriptKind
  quiz: QuizData
}) {
  const settings = useSettings()
  const navigate = useNavigate()
  const [index, setIndex] = useState(0)
  const [answers, setAnswers] = useState<number[]>([])
  const [score, setScore] = useState<number | null>(null)
  const [error, setError] = useState('')
  const heading = useRef<HTMLHeadingElement>(null)

  const question = quiz.questions[index]
  const chosen = answers.length > index ? answers[index] : null
  const last = index === quiz.questions.length - 1
  const total = quiz.questions.length

  // Move focus to each new question so screen readers announce it.
  useEffect(() => {
    heading.current?.focus()
  }, [index])

  async function choose(option: number) {
    if (chosen !== null) return
    const next = [...answers, option]
    setAnswers(next)
    if (next.length === total) {
      // Saved as soon as the last question is answered, so leaving now keeps the score.
      try {
        setScore((await saveQuizAttempt(textId, quiz, next)).score)
      } catch {
        setError('The score could not be saved.')
      }
    }
  }

  const correct = chosen !== null && chosen === question.answer
  const lang = script === 'trad' ? 'zh-Hant' : 'zh-Hans'

  return (
    <div className="screen quiz" data-testid="quiz">
      <div className="quiz-header">
        <span className="muted">
          Question {index + 1} of {total} · {title}
        </span>
        {score === null && (
          <button onClick={() => navigate('/')} aria-label="Quit quiz">
            Quit
          </button>
        )}
      </div>
      <h1
        className="quiz-question"
        ref={heading}
        tabIndex={-1}
        lang={lang}
        data-testid="quiz-question"
        style={{ fontFamily: FONT_STACKS[settings.fontChoice], fontSize: settings.fontSize }}
      >
        {question.q}
      </h1>
      <ol className="quiz-options" lang={lang}>
        {question.options.map((option, i) => {
          const state =
            chosen === null ? '' : i === question.answer ? 'correct' : i === chosen ? 'wrong' : 'other'
          return (
            <li key={i}>
              <button
                className={`quiz-option ${state}`}
                aria-disabled={chosen !== null}
                aria-pressed={chosen === i}
                onClick={() => void choose(i)}
                style={{
                  fontFamily: FONT_STACKS[settings.fontChoice],
                  fontSize: Math.round(settings.fontSize * 0.85),
                }}
              >
                <span className="letter" aria-hidden="true">
                  {state === 'correct' ? '✓' : state === 'wrong' ? '✗' : LETTERS[i]}
                </span>
                <span className="sr-only">{LETTERS[i]}. </span>
                <span>{option}</span>
              </button>
            </li>
          )
        })}
      </ol>
      <div role="status" aria-live="polite" data-testid="quiz-feedback" className="quiz-feedback">
        {chosen !== null &&
          (correct ? '✓ Correct' : `✗ Incorrect. The answer is ${LETTERS[question.answer]}.`)}
      </div>
      {chosen !== null && !last && (
        <button className="primary" onClick={() => setIndex(index + 1)}>
          Next question
        </button>
      )}
      {chosen !== null && last && (
        <div className="quiz-result">
          {score !== null && (
            <p data-testid="quiz-score">
              You got {score} of {total} right.
            </p>
          )}
          {error && <p className="notice error">{error}</p>}
          <button className="primary" onClick={() => navigate('/')}>
            Return to library
          </button>
        </div>
      )}
    </div>
  )
}
