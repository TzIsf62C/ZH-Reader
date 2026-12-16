import { useLiveQuery } from 'dexie-react-hooks'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { compareTitles } from '../core/sortTitles.ts'
import type { TextFile, TextMeta } from '../core/types.ts'
import { backupReminderDue } from '../db/backup.ts'
import { db } from '../db/db.ts'
import { deleteText, importTexts, type DuplicateDecision, type ImportOutcome } from '../db/importer.ts'
import { latestQuizAttempts } from '../db/quiz.ts'
import { allTags } from '../db/tags.ts'
import { useSettings } from './hooks.ts'
import { Modal } from './Modal.tsx'
import { TagEditor } from './TagEditor.tsx'

const SCRIPT_LABEL = { simp: 'Simplified', trad: 'Traditional', mixed: 'Mixed' } as const

const STATUS_LABEL = { unread: 'Unread', read: 'Read', all: 'All' } as const

interface LibraryView {
  status: keyof typeof STATUS_LABEL
  tag: string | null
  desc: boolean
}

// Kept for the session, so opening a text and coming back keeps the view; a new launch shows Unread.
const VIEW_KEY = 'zh-reader:library-view'
const DEFAULT_VIEW: LibraryView = { status: 'unread', tag: null, desc: false }

function loadView(): LibraryView {
  try {
    const v = JSON.parse(sessionStorage.getItem(VIEW_KEY) ?? 'null') as Partial<LibraryView> | null
    if (!v) return DEFAULT_VIEW
    return {
      status: v.status && v.status in STATUS_LABEL ? v.status : 'unread',
      tag: typeof v.tag === 'string' ? v.tag : null,
      desc: v.desc === true,
    }
  } catch {
    return DEFAULT_VIEW
  }
}

/** Grey ring for unread; green disc with a grey check once read. */
function ReadStatus({ read }: { read: boolean }) {
  return (
    <svg
      className="read-status"
      width="20"
      height="20"
      viewBox="0 0 20 20"
      role="img"
      aria-label={read ? 'Read' : 'Unread'}
      data-testid="read-status"
    >
      {read ? (
        <>
          <circle cx="10" cy="10" r="9" fill="var(--status-read)" />
          <path
            d="M5.5 10.5l3 3 6-6.5"
            fill="none"
            stroke="var(--status-check)"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      ) : (
        <circle cx="10" cy="10" r="8" fill="none" stroke="var(--status-unread)" strokeWidth="2" />
      )}
    </svg>
  )
}

export default function Library() {
  const settings = useSettings()
  const texts = useLiveQuery(() => db.texts.toArray(), [])
  const hasSessions = useLiveQuery(async () => (await db.readingSessions.count()) > 0, [])
  const quizScores = useLiveQuery(() => latestQuizAttempts(), [])
  const location = useLocation()
  const navigate = useNavigate()
  // A one-time message from the screen that sent us here (Mark as finished).
  const [notice] = useState(() => (location.state as { notice?: string } | null)?.notice ?? '')
  useEffect(() => {
    // Clear it from history, so going back or reloading doesn't show it again.
    if (location.state) navigate(location.pathname, { replace: true, state: null })
  }, [location.state, location.pathname, navigate])
  const [outcomes, setOutcomes] = useState<ImportOutcome[]>([])
  const [dup, setDup] = useState<{
    existing: TextMeta
    incoming: TextFile
    resolve: (d: DuplicateDecision) => void
  } | null>(null)
  const [toDelete, setToDelete] = useState<TextMeta | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const [view, setViewState] = useState(loadView)
  const [selecting, setSelecting] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [menuFor, setMenuFor] = useState<string | null>(null)
  const [tagging, setTagging] = useState<TextMeta[] | null>(null)

  function setView(next: LibraryView) {
    setViewState(next)
    sessionStorage.setItem(VIEW_KEY, JSON.stringify(next))
  }

  const tags = useMemo(() => allTags(texts ?? []), [texts])
  // A tag that is no longer on any text stops filtering.
  const activeTag = view.tag && tags.includes(view.tag) ? view.tag : null
  const shown = useMemo(() => {
    const list = (texts ?? []).filter(
      (t) =>
        (view.status === 'all' || (view.status === 'read') === t.finishedCount > 0) &&
        (activeTag === null || t.tags.includes(activeTag)),
    )
    list.sort((a, b) => (view.desc ? compareTitles(b.title, a.title) : compareTitles(a.title, b.title)))
    return list
  }, [texts, view.status, view.desc, activeTag])
  // Only texts still on screen are acted on, if the filter changed after selecting.
  const selectedTexts = shown.filter((t) => selected.has(t.textId))

  function toggleSelected(id: string) {
    setSelected((s) => {
      const next = new Set(s)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function endSelect() {
    setSelecting(false)
    setSelected(new Set())
  }

  async function onFiles(list: FileList | null) {
    if (!list || list.length === 0) return
    const files = await Promise.all(
      Array.from(list).map(async (f) => ({ name: f.name, text: await f.text() })),
    )
    const result = await importTexts(
      files,
      (existing, incoming) =>
        new Promise<DuplicateDecision>((resolve) => setDup({ existing, incoming, resolve })),
    )
    setOutcomes(result)
    if (input.current) input.current.value = ''
  }

  const remind =
    !!hasSessions && backupReminderDue(settings.lastExportAt, settings.exportReminderDays)

  return (
    <div className="screen">
      <h1>Library</h1>
      {remind && (
        <div className="banner" role="status">
          Back up your data.{' '}
          {settings.lastExportAt
            ? `Last export: ${new Date(settings.lastExportAt).toLocaleDateString()}.`
            : 'You have never exported.'}{' '}
          <Link to="/settings">Export now</Link>
        </div>
      )}
      <div className="row">
        <button className="primary" onClick={() => input.current?.click()}>
          Import texts…
        </button>
        <input
          ref={input}
          type="file"
          accept=".json,application/json"
          multiple
          hidden
          aria-label="Import text files"
          data-testid="import-input"
          onChange={(e) => void onFiles(e.target.files)}
        />
        <span className="spacer" />
        {texts && texts.length > 0 && (
          <button aria-pressed={selecting} onClick={() => (selecting ? endSelect() : setSelecting(true))}>
            {selecting ? 'Done' : 'Select'}
          </button>
        )}
      </div>

      <div aria-live="polite">
        {notice && (
          <div className="notice" data-testid="library-notice">
            {notice}
          </div>
        )}
        {outcomes.map((o, i) => (
          <div key={i} className={`notice${o.status === 'error' ? ' error' : ''}`}>
            <strong>{o.fileName}</strong>:{' '}
            {o.status === 'error' && o.message}
            {o.status === 'imported' && `Imported “${o.title}”.`}
            {o.status === 'replaced' && `Replaced “${o.title}”.`}
            {o.status === 'skipped' && `Skipped “${o.title}” (already in library).`}
          </div>
        ))}
      </div>

      {texts && texts.length === 0 && (
        <p className="muted">No texts yet. Import annotated JSON files produced by the preprocessor.</p>
      )}
      {texts && texts.length > 0 && (
        <div className="lib-toolbar">
          <div className="row">
            <div className="seg" role="group" aria-label="Show">
              {(['unread', 'read', 'all'] as const).map((st) => (
                <button key={st} aria-pressed={view.status === st} onClick={() => setView({ ...view, status: st })}>
                  {STATUS_LABEL[st]}
                </button>
              ))}
            </div>
            <span className="spacer" />
            <button
              onClick={() => setView({ ...view, desc: !view.desc })}
              aria-label={view.desc ? 'Sorted by title Z to A' : 'Sorted by title A to Z'}
              data-testid="sort-toggle"
            >
              Title {view.desc ? 'Z→A' : 'A→Z'}
            </button>
          </div>
          {tags.length > 0 && (
            <div className="chips" role="group" aria-label="Filter by tag">
              <button className="chip" aria-pressed={activeTag === null} onClick={() => setView({ ...view, tag: null })}>
                All
              </button>
              {tags.map((t) => (
                <button key={t} className="chip" aria-pressed={activeTag === t} onClick={() => setView({ ...view, tag: t })}>
                  {t}
                </button>
              ))}
            </div>
          )}
          {selecting && (
            <div className="row select-bar">
              <span>{selectedTexts.length} selected</span>
              <button onClick={() => setSelected(new Set(shown.map((t) => t.textId)))} disabled={shown.length === 0}>
                Select all shown
              </button>
              <span className="spacer" />
              <button className="primary" disabled={selectedTexts.length === 0} onClick={() => setTagging(selectedTexts)}>
                Tags…
              </button>
            </div>
          )}
        </div>
      )}
      {texts && texts.length > 0 && shown.length === 0 && (
        <p className="muted" data-testid="library-empty">
          {view.status === 'unread' ? 'No unread texts' : view.status === 'read' ? 'No read texts' : 'No texts'}
          {activeTag ? ` tagged “${activeTag}”.` : '.'}{' '}
          <button
            className="link-button"
            onClick={() => setView({ status: 'all', tag: null, desc: view.desc })}
          >
            Show all
          </button>
        </p>
      )}
      {shown.map((t) => {
        const progress = t.tokenCount ? Math.min(1, t.position / t.tokenCount) : 0
        const read = t.finishedCount > 0
        const quiz = quizScores?.get(t.textId)
        const isSelected = selected.has(t.textId)
        return (
          <div
            className={`card lib-card${isSelected ? ' selected' : ''}`}
            key={t.textId}
            data-testid="library-item"
          >
            <div className="lib-head">
              {selecting ? (
                <label className="lib-title lib-select">
                  <input
                    type="checkbox"
                    checked={isSelected}
                    onChange={() => toggleSelected(t.textId)}
                    aria-label={`Select ${t.title}`}
                  />
                  <span className="card-title">{t.title}</span>
                </label>
              ) : (
                <Link to={`/read/${t.textId}`} className="lib-title card-title">
                  {t.title}
                </Link>
              )}
              {!selecting && (
                <button
                  className="menu-button"
                  aria-label={`More for ${t.title}`}
                  aria-haspopup="menu"
                  aria-expanded={menuFor === t.textId}
                  onClick={() => setMenuFor(menuFor === t.textId ? null : t.textId)}
                >
                  ⋯
                </button>
              )}
              {menuFor === t.textId && (
                <>
                  <div className="menu-backdrop" onClick={() => setMenuFor(null)} />
                  <div className="menu" role="menu" onKeyDown={(e) => e.key === 'Escape' && setMenuFor(null)}>
                    <button
                      role="menuitem"
                      autoFocus
                      onClick={() => {
                        setMenuFor(null)
                        setTagging([t])
                      }}
                    >
                      Edit tags…
                    </button>
                    <button
                      role="menuitem"
                      onClick={() => {
                        setMenuFor(null)
                        setToDelete(t)
                      }}
                    >
                      Delete
                    </button>
                  </div>
                </>
              )}
            </div>
            <div className="row muted lib-meta">
              <ReadStatus read={read} />
              <span className="badge hsk" data-testid="text-level">
                {t.level === 'unknown' ? 'HSK ?' : `HSK ${t.level}`}
              </span>
              <span className="badge">{SCRIPT_LABEL[t.script]}</span>
              <span>{t.length.toLocaleString()} characters</span>
              {quiz && (
                <span data-testid="quiz-score">
                  Quiz {quiz.score}/{quiz.total}
                </span>
              )}
              {t.tags.map((tag) => (
                <span key={tag} className="tag-label">
                  {tag}
                </span>
              ))}
            </div>
            {!read && progress > 0 && (
              <div
                className="progress lib-progress"
                role="progressbar"
                aria-valuenow={Math.round(progress * 100)}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label="Reading progress"
              >
                <div style={{ width: `${progress * 100}%` }} />
              </div>
            )}
          </div>
        )
      })}

      {tagging && <TagEditor texts={tagging} knownTags={tags} onClose={() => setTagging(null)} />}

      {dup && (
        <Modal
          title="Already in your library"
          actions={
            <>
              <button
                onClick={() => {
                  dup.resolve('skip')
                  setDup(null)
                }}
              >
                Skip
              </button>
              <button
                className="primary"
                onClick={() => {
                  dup.resolve('replace')
                  setDup(null)
                }}
              >
                Replace
              </button>
            </>
          }
        >
          <p>
            “{dup.incoming.title}” is already imported. Replace it with this file? Your reading position and
            finish history are kept.
          </p>
        </Modal>
      )}

      {toDelete && (
        <Modal
          title="Delete text?"
          onClose={() => setToDelete(null)}
          actions={
            <>
              <button onClick={() => setToDelete(null)}>Cancel</button>
              <button
                className="primary"
                onClick={() => {
                  void deleteText(toDelete.textId)
                  setToDelete(null)
                }}
              >
                Delete
              </button>
            </>
          }
        >
          <p>
            Remove “{toDelete.title}” from the library? Word counts and reading history are not affected.
          </p>
        </Modal>
      )}
    </div>
  )
}
