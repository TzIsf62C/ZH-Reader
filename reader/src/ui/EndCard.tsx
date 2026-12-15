import { useLiveQuery } from 'dexie-react-hooks'
import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { formatDate } from '../core/dates.ts'
import { db } from '../db/db.ts'
import { finishText, getLastSession, undoLastFinish } from '../db/finish.ts'
import { Modal } from './Modal.tsx'

type Intent = 'finish' | 'quiz'

export function EndCard({
  textId,
  title,
  hasQuiz,
  left,
  width,
  active,
}: {
  textId: string
  title: string
  /** Shows Take Quiz, which finishes the text and then starts its quiz. */
  hasQuiz: boolean
  left: number
  width: number
  active: boolean
}) {
  const navigate = useNavigate()
  const meta = useLiveQuery(() => db.texts.get(textId), [textId])
  const lastSession = useLiveQuery(() => getLastSession(), [])
  const [confirm, setConfirm] = useState<{ date: string; intent: Intent } | null>(null)
  const [message, setMessage] = useState('')

  const startQuiz = () => navigate(`/quiz/${textId}`)

  async function finish(intent: Intent, confirmRepeat: boolean) {
    const res = await finishText(textId, { confirmRepeat })
    if (res.status === 'needs-confirmation') setConfirm({ date: res.lastDate, intent })
    else if (res.status === 'missing') setMessage('This text is no longer in the library.')
    else if (intent === 'quiz') startQuiz()
    else navigate('/', { state: { notice: `Counted ${res.session.wordCount} words in “${title}”.` } })
  }

  async function undo() {
    const res = await undoLastFinish()
    setMessage(res.status === 'undone' ? 'Last finish undone.' : 'Nothing to undo.')
  }

  const canUndo = lastSession && lastSession.textId === textId

  return (
    <div className="end-card" style={{ left, width }} data-testid="end-card" inert={!active}>
      <h2>End of “{title}”</h2>
      <p className="muted">
        {meta?.finishedCount ? `Finished ×${meta.finishedCount}` : 'Not finished yet'}
      </p>
      <button className="primary" onClick={() => void finish('finish', false)}>
        Mark as finished
      </button>
      {hasQuiz && (
        <button className="primary" onClick={() => void finish('quiz', false)}>
          Take Quiz
        </button>
      )}
      {canUndo && (
        <button onClick={() => void undo()}>
          Undo last finish ({formatDate(lastSession.completedDate)})
        </button>
      )}
      <button onClick={() => navigate('/')}>Back to library</button>
      <div role="status" aria-live="polite" data-testid="finish-message">
        {message}
      </div>
      {confirm && (
        <Modal
          title="Finish again?"
          onClose={() => setConfirm(null)}
          actions={
            <>
              <button onClick={() => setConfirm(null)}>Cancel</button>
              {confirm.intent === 'quiz' && (
                <button
                  onClick={() => {
                    setConfirm(null)
                    startQuiz()
                  }}
                >
                  Don’t count
                </button>
              )}
              <button
                className="primary"
                onClick={() => {
                  setConfirm(null)
                  void finish(confirm.intent, true)
                }}
              >
                Count again
              </button>
            </>
          }
        >
          <p>You already finished this on {formatDate(confirm.date)}. Count it again?</p>
          {confirm.intent === 'quiz' && <p className="muted">The quiz starts either way.</p>}
        </Modal>
      )}
    </div>
  )
}
