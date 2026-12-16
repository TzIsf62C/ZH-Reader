import { useLiveQuery } from 'dexie-react-hooks'
import { useState, type CSSProperties, type Ref } from 'react'
import { useNavigate } from 'react-router-dom'
import { formatDate } from '../core/dates.ts'
import { db } from '../db/db.ts'
import { finishText, markUnread } from '../db/finish.ts'
import { Modal } from './Modal.tsx'

type Intent = 'finish' | 'quiz'

interface EndActionsProps {
  textId: string
  title: string
  /** Shows Take Quiz, which marks the text read and then starts its quiz. */
  hasQuiz: boolean
  /** Read count to show until the live count loads (avoids the buttons reflowing on open). */
  initialReads: number
  className?: string
  style?: CSSProperties
  active: boolean
  testId?: string
  ref?: Ref<HTMLDivElement>
}

/** Mark Read, Mark unread (once read) and Take Quiz, with their confirmations. */
export function EndActions({
  textId,
  title,
  hasQuiz,
  initialReads,
  className,
  style,
  active,
  testId,
  ref,
}: EndActionsProps) {
  const navigate = useNavigate()
  const meta = useLiveQuery(() => db.texts.get(textId), [textId])
  const [confirm, setConfirm] = useState<{ date: string; intent: Intent } | null>(null)
  const [confirmUnread, setConfirmUnread] = useState(false)
  const [message, setMessage] = useState('')
  const reads = meta ? meta.finishedCount : initialReads

  const startQuiz = () => navigate(`/quiz/${textId}`)

  async function finish(intent: Intent, confirmRepeat: boolean) {
    const res = await finishText(textId, { confirmRepeat })
    if (res.status === 'needs-confirmation') setConfirm({ date: res.lastDate, intent })
    else if (res.status === 'missing') setMessage('This text is no longer in the library.')
    else if (intent === 'quiz') startQuiz()
    else navigate('/', { state: { notice: `Counted ${res.session.wordCount} words in “${title}”.` } })
  }

  async function unread() {
    setConfirmUnread(false)
    await markUnread(textId)
    setMessage('Marked unread.')
  }

  return (
    <div className={className} style={style} ref={ref} inert={!active} data-testid={testId}>
      <div className="end-buttons">
        <button className="primary" onClick={() => void finish('finish', false)}>
          Mark Read
        </button>
        {hasQuiz && (
          <button className="primary" onClick={() => void finish('quiz', false)}>
            Take Quiz
          </button>
        )}
        {reads > 0 && <button onClick={() => setConfirmUnread(true)}>Mark unread</button>}
      </div>
      <div role="status" aria-live="polite" data-testid="finish-message">
        {message}
      </div>
      {confirm && (
        <Modal
          title="Read again?"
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
          <p>You already read this on {formatDate(confirm.date)}. Count it again?</p>
          {confirm.intent === 'quiz' && <p className="muted">The quiz starts either way.</p>}
        </Modal>
      )}
      {confirmUnread && (
        <Modal
          title="Mark as unread?"
          onClose={() => setConfirmUnread(false)}
          actions={
            <>
              <button onClick={() => setConfirmUnread(false)}>Cancel</button>
              <button className="primary" onClick={() => void unread()}>
                Mark unread
              </button>
            </>
          }
        >
          <p>
            This removes {reads === 1 ? 'the read' : `all ${reads} reads`} of “{title}” and the word counts{' '}
            {reads === 1 ? 'it' : 'they'} added.
          </p>
        </Modal>
      )}
    </div>
  )
}

/** The page after the text, used when the buttons don't fit under the last line. */
export function EndCard({
  textId,
  title,
  hasQuiz,
  initialReads,
  left,
  width,
  active,
}: {
  textId: string
  title: string
  hasQuiz: boolean
  initialReads: number
  left: number
  width: number
  active: boolean
}) {
  const meta = useLiveQuery(() => db.texts.get(textId), [textId])
  const reads = meta ? meta.finishedCount : initialReads
  return (
    <div className="end-card" style={{ left, width }} data-testid="end-card" inert={!active}>
      <h2>End of “{title}”</h2>
      <p className="muted">{reads ? `Read ×${reads}` : 'Not read yet'}</p>
      <EndActions
        textId={textId}
        title={title}
        hasQuiz={hasQuiz}
        initialReads={initialReads}
        active={active}
        className="end-actions"
      />
    </div>
  )
}
