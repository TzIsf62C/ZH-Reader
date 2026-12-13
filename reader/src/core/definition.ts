import type { DefProvenance, DefSource, Token, WordEntry } from './types.ts'

/** The placeholder the annotators write when a word has no definition. */
export const UNAVAILABLE = '[definition unavailable]'

export const SOURCE_LABELS: Record<DefSource, string> = {
  dictionary: 'Dictionary',
  contextual: 'Contextual',
  glossary: 'Glossary',
  unknown: 'Unknown',
}

const BASIS_LABELS: Record<string, string> = {
  components: 'From its characters',
  transparent_compound: 'From its parts (transparent compound)',
  sentence_context: 'From the surrounding text',
  identified_referent: 'Identified from the text',
}

export type SourceDetail =
  | { kind: 'basis'; label: string; note: string }
  | { kind: 'glossary'; file: string; source: string; url: string | null }

export interface DefinitionView {
  /** The definition source, or null for files without provenance (API mode, older files). */
  source: DefSource | null
  /** Badge text: the source label, or Claude/Local for files without provenance. */
  label: string | null
  /** The definition to show, or null when there is none. */
  def: string | null
  /** The dictionary definition, when it differs from the one shown. */
  dictionaryDef: string | null
  /** The sense this text uses, shown under a dictionary gloss when no dictionary sense fits. */
  inContext: string | null
  /**
   * Evidence for a contextual gloss or an inContext sense, or the source of a glossary gloss,
   * shown on demand.
   */
  detail: SourceDetail | null
}

const isUsable = (def: string | undefined): def is string => !!def && def !== UNAVAILABLE

/** Only http(s) sources become links; anything else (such as "derived") is shown as text. */
export function sourceUrl(source: string): string | null {
  try {
    const url = new URL(source)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null
  } catch {
    return null
  }
}

/**
 * A source URL shortened for display: host and path, percent-escapes decoded where they are
 * valid. A malformed escape (such as "100%_Crit") is shown as written, never thrown.
 */
export function displayUrl(url: string): string {
  let shown: string
  try {
    const u = new URL(url)
    shown = u.host + u.pathname
  } catch {
    return url
  }
  try {
    shown = decodeURI(shown)
  } catch {
    // keep the raw host and path
  }
  return shown.replace(/\/$/, '')
}

export function sourceDetail(p: DefProvenance): SourceDetail | null {
  if (p.defSource === 'contextual' && p.basis) {
    return { kind: 'basis', label: BASIS_LABELS[p.basis.kind] ?? p.basis.kind, note: p.basis.note }
  }
  if (p.defSource === 'glossary' && p.glossary) {
    return { kind: 'glossary', ...p.glossary, url: sourceUrl(p.glossary.source) }
  }
  return null
}

/**
 * The provenance of one occurrence: the token's own when it has one (a word can be glossed
 * from the glossary in one sentence and from the dictionary in another), else the word's.
 */
export function provenanceOf(token: Token, entry: WordEntry): DefProvenance {
  return token.defSource ? token : entry
}

/**
 * How to display the definition of one tapped token.
 *
 * The token holds the gloss written for this occurrence and, in annotated files, its source;
 * the word entry holds the dictionary definition (the placeholder for words missing from the
 * dictionary) and a word-level source, used when the token has none.
 */
export function describeDefinition(token: Token, entry: WordEntry): DefinitionView {
  const shown = token.def ?? entry.def
  const def = isUsable(shown) ? shown : null
  const dictionaryDef =
    isUsable(entry.def) && token.def && token.def !== entry.def ? entry.def : null
  const provenance = provenanceOf(token, entry)

  if (!provenance.defSource) {
    const label = token.src === 'claude' ? 'Claude' : token.src === 'local' ? 'Local' : null
    return { source: null, label, def, dictionaryDef, inContext: null, detail: null }
  }
  // An occurrence with no gloss (a chunk that fell back to local annotation) is unknown here,
  // not labeled with a source it doesn't show.
  const source: DefSource = def === null ? 'unknown' : provenance.defSource
  // The dictionary gloss comes first; the sense this text uses is a labeled line beneath it.
  const sense = source === 'dictionary' ? token.inContext : undefined
  return {
    source,
    label: SOURCE_LABELS[source],
    def: source === 'unknown' ? null : def,
    // A glossary override of a dictionary word still shows the dictionary sense beside it.
    dictionaryDef: source === 'dictionary' || source === 'glossary' ? dictionaryDef : null,
    inContext: sense ? sense.def : null,
    detail: sense
      ? { kind: 'basis', label: BASIS_LABELS[sense.basis.kind] ?? sense.basis.kind, note: sense.basis.note }
      : source === provenance.defSource
        ? sourceDetail(provenance)
        : null,
  }
}

/**
 * The provenance to save with a vocab entry, matching what the panel showed. A word saved
 * from a token with an inContext sense keeps its dictionary gloss and source: the sense is
 * specific to one text.
 */
export function vocabProvenance(view: DefinitionView, token: Token, entry: WordEntry): DefProvenance {
  if (!view.source) return {}
  const provenance = provenanceOf(token, entry)
  const out: DefProvenance = { defSource: view.source }
  if (view.source === 'contextual' && provenance.basis) out.basis = { ...provenance.basis }
  if (view.source === 'glossary' && provenance.glossary) out.glossary = { ...provenance.glossary }
  return out
}
