import { useEffect, useRef, useState } from 'react'
import type { TextMeta } from '../core/types.ts'
import { applyTagChanges, canonicalTag, normalizeTag } from '../db/tags.ts'
import { Modal } from './Modal.tsx'

type TagState = 'on' | 'off' | 'mixed'

function initialState(tag: string, texts: TextMeta[]): TagState {
  const n = texts.filter((t) => t.tags.some((x) => x.toLowerCase() === tag.toLowerCase())).length
  return n === 0 ? 'off' : n === texts.length ? 'on' : 'mixed'
}

function TagCheckbox({ tag, state, onToggle }: { tag: string; state: TagState; onToggle: () => void }) {
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = state === 'mixed'
  }, [state])
  return (
    <label className="tag-option">
      <input ref={ref} type="checkbox" checked={state === 'on'} onChange={onToggle} />
      <span>{tag}</span>
    </label>
  )
}

/** Edits the tags of one text, or of several at once (only the tags you change are applied). */
export function TagEditor({ texts, knownTags, onClose }: { texts: TextMeta[]; knownTags: string[]; onClose: () => void }) {
  const [tags, setTags] = useState(knownTags)
  const [initial] = useState(() => new Map(knownTags.map((t) => [t, initialState(t, texts)])))
  const [states, setStates] = useState(() => new Map(initial))
  const [draft, setDraft] = useState('')

  function toggle(tag: string) {
    setStates((s) => new Map(s).set(tag, s.get(tag) === 'on' ? 'off' : 'on'))
  }

  function addDraft() {
    const name = normalizeTag(draft)
    if (!name) return
    const tag = canonicalTag(name, tags)
    if (!tags.includes(tag)) setTags([...tags, tag])
    setStates((s) => new Map(s).set(tag, 'on'))
    setDraft('')
  }

  async function save() {
    const add: string[] = []
    const remove: string[] = []
    for (const [tag, state] of states) {
      if (state === (initial.get(tag) ?? 'off')) continue
      if (state === 'on') add.push(tag)
      else if (state === 'off') remove.push(tag)
    }
    await applyTagChanges(
      texts.map((t) => t.textId),
      add,
      remove,
    )
    onClose()
  }

  const title = texts.length === 1 ? `Tags for “${texts[0].title}”` : `Tags for ${texts.length} texts`
  return (
    <Modal
      title={title}
      onClose={onClose}
      actions={
        <>
          <button onClick={onClose}>Cancel</button>
          <button className="primary" onClick={() => void save()}>
            Save
          </button>
        </>
      }
    >
      {tags.length > 0 ? (
        <div className="tag-options">
          {tags.map((t) => (
            <TagCheckbox key={t} tag={t} state={states.get(t) ?? 'off'} onToggle={() => toggle(t)} />
          ))}
        </div>
      ) : (
        <p className="muted">No tags yet. Add one below.</p>
      )}
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault()
          addDraft()
        }}
      >
        <input
          type="text"
          aria-label="New tag"
          placeholder="New tag"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          style={{ flex: 1 }}
        />
        <button type="submit" disabled={!normalizeTag(draft)}>
          Add
        </button>
      </form>
    </Modal>
  )
}
