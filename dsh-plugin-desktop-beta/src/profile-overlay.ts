/**
 * Editing the Profile patch layer without ever leaving it unparsable.
 *
 * A Profile's `cordis.patch.yml` is a top-level YAML array. Upstream seeds a new Profile with
 * three comment lines and an empty flow array, so the very first file an install sees is `[]`
 * on its own line. That `[]` is a complete document: appending `- id: …` entries below it
 * produces a second document without a `---` separator, and the Host then refuses to boot with
 * `end of the stream or a document separator is expected`. Beta 27 did exactly that on every
 * fresh Profile (#1130 diagnostics), which left the app stuck on the recovery screen.
 *
 * These helpers therefore treat the file as a document to rebuild, not as text to extend:
 * read it, classify its top-level shape, fold our own entries back in, prove the result is one
 * block sequence, and only then write it (atomically, keeping a backup when the file had to be
 * repaired).
 * @module profile-overlay
 */

import { copyFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'

/** The shapes this editor understands; `unsafe` is anything it must rebuild instead of extend. */
export type OverlayShape = 'empty' | 'sequence' | 'unsafe'

export interface OverlayDocument {
  /** The file as read, BOM-free. */
  text: string
  /** Its lines, without the trailing empty element a final newline produces. */
  lines: string[]
  /** What the top-level structure is. */
  shape: OverlayShape
  /** Whether a flow root (`[]`, `{}`, `---`) had to be dropped before this could be merged. */
  droppedFlowRoot: boolean
}

export interface ComposedOverlay {
  text: string
  /** Owned entries replaced by this edit. */
  removed: number
  /** Whether the file had to be rebuilt rather than extended. */
  repaired: boolean
}

const BOM = /^\uFEFF/

/** Lines that carry structure rather than comments or blank space. */
function structuralLines(text: string): string[] {
  return text
    .split('\n')
    .map(line => line.replace(BOM, ''))
    .filter(line => {
      const trimmed = line.trim()
      return trimmed !== '' && !trimmed.startsWith('#')
    })
}

/** Classify the top-level shape of a patch layer. */
export function classifyOverlay(text: string): OverlayShape {
  const structural = structuralLines(text)
  if (structural.length === 0) return 'empty'
  // A flow array or mapping standing alone is an empty document: it holds no entries to keep.
  if (structural.length === 1 && /^(\[\]|\{\})$/.test((structural[0] ?? '').replace(/\s+/g, ''))) return 'empty'
  return structural.every(line => /^-(\s|$)/.test(line) || /^\s/.test(line)) ? 'sequence' : 'unsafe'
}

/** Drop a flow root that closes the document before our entries start, and note that we did. */
function dropFlowRoot(text: string): { text: string; dropped: boolean } {
  const lines = text.split('\n').map(line => line.replace(BOM, ''))
  let dropped = false
  const kept = lines.filter(line => {
    if (!/^(\[\]|\{\}|---|\.\.\.)$/.test(line.trim()) || /^\s/.test(line)) return true
    dropped = true
    return false
  })
  return { text: kept.join('\n'), dropped }
}

/** The comment block a profile template starts with; kept so the user still sees the hint. */
function leadingComments(text: string): string {
  const out: string[] = []
  for (const line of text.split('\n').map(line => line.replace(BOM, ''))) {
    const trimmed = line.trim()
    if (trimmed === '' && out.length === 0) continue
    if (trimmed.startsWith('#')) { out.push(line); continue }
    if (trimmed === '' && out.length > 0) { out.push(line); continue }
    break
  }
  while (out.length > 0 && (out[out.length - 1] ?? '').trim() === '') out.pop()
  return out.join('\n')
}

/** Read a patch layer, reporting its shape instead of parsing YAML. */
export function readOverlay(text: string): OverlayDocument {
  const clean = text.replace(BOM, '')
  const dropped = dropFlowRoot(clean)
  const lines = dropped.text.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return {
    text: clean,
    // A flow root holds no entries, so callers merge against the layer without it.
    lines,
    // The shape describes the file as written: `[]` followed by entries is unsafe even though
    // dropping the flow root would leave a usable sequence, because that is the file the Host
    // rejects and the caller may have to rebuild it.
    shape: classifyOverlay(clean),
    droppedFlowRoot: dropped.dropped,
  }
}

/**
 * Remove the entries this shell owns, together with the comment lines directly above them.
 * An entry runs from a column-zero `- ` header to the next one, so an indented body goes with it.
 */
export function stripOwnedEntries(text: string, ownedIds: readonly string[]): { lines: string[]; removed: number } {
  const owned = new Set(ownedIds)
  const kept: string[] = []
  let pending: string[] = []
  let removed = 0
  let skip = false
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(BOM, '')
    if (/^-\s/.test(line)) {
      const header = /^-\s*id:\s*([A-Za-z0-9._-]+)\s*$/.exec(line)
      const id = header?.[1]
      if (id !== undefined && owned.has(id)) {
        pending = []
        removed += 1
        skip = true
        continue
      }
      kept.push(...pending, line)
      pending = []
      skip = false
      continue
    }
    if (skip) continue
    if (line.trim().startsWith('#')) { pending.push(line); continue }
    kept.push(...pending, line)
    pending = []
  }
  kept.push(...pending)
  while (kept.length > 0 && (kept[kept.length - 1] ?? '') === '') kept.pop()
  return { lines: kept, removed }
}

/** Throw unless the text is exactly one block sequence (or comments only), which is what the Host accepts. */
export function assertSingleSequence(text: string): void {
  const structural = structuralLines(text)
  if (structural.length === 0) return
  // A lone flow array is one empty document, which is what an empty layer should say.
  if (structural.length === 1 && /^\[\]$/.test((structural[0] ?? '').replace(/\s+/g, ''))) return
  const first = structural[0] ?? ''
  if (!/^-(\s|$)/.test(first)) {
    throw new Error(`overlay would not start with a sequence entry: ${JSON.stringify(first)}`)
  }
  const stray = structural.find(line => !/^-(\s|$)/.test(line) && !/^\s/.test(line))
  if (stray !== undefined) {
    throw new Error(`overlay would hold a second document: ${JSON.stringify(stray)}`)
  }
}

/**
 * Rebuild the layer as one block sequence: drop a flow root, keep entries we do not own, put
 * `blocks` at the end. An empty result keeps the template's `[]` so the file still parses as an
 * array rather than as `null`.
 */
export function composeOverlay(text: string, ownedIds: readonly string[], blocks: readonly string[]): ComposedOverlay {
  const dropped = dropFlowRoot(text)
  const rest = classifyOverlay(dropped.text)
  // Entries that survive a dropped flow root are still usable; only an unreadable shape has to be
  // rebuilt from the template's comments.
  const base = rest === 'unsafe' ? leadingComments(dropped.text) : dropped.text
  const { lines, removed } = stripOwnedEntries(base, ownedIds)
  while (lines.length > 0 && (lines[lines.length - 1] ?? '').trim() === '') lines.pop()
  const body = [...lines, ...blocks]
  // Comments alone parse as `null`, which is not an array: an empty layer keeps `[]`.
  if (!body.some(line => /^-(\s|$)/.test(line))) body.push('[]')
  const next = `${body.join('\n')}\n`
  assertSingleSequence(next)
  return { text: next, removed, repaired: rest === 'unsafe' || dropped.dropped }
}

export interface OverlayWrite {
  /** Keep the previous bytes beside the file (`<name>.bak-<stamp>`). */
  backup: boolean
  /** Diagnostics sink; a repair is worth a warning. */
  log?: (message: string, level: 'info' | 'warn') => void
}

/** Write a composed layer atomically, backing up anything this edit had to rebuild. */
export function writeOverlay(path: string, composed: ComposedOverlay, options: OverlayWrite): void {
  assertSingleSequence(composed.text)
  if (composed.repaired && existsSync(path)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const backup = `${path}.bak-${stamp}`
    try { copyFileSync(path, backup) } catch (error) { options.log?.(`overlay backup skipped: ${String(error)}`, 'warn') }
  }
  const temporary = `${path}.tmp-${process.pid.toString(36)}`
  try {
    writeFileSync(temporary, composed.text, { encoding: 'utf8', mode: 0o600 })
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
  if (composed.repaired) {
    options.log?.(`overlay rebuilt as one document (${String(composed.removed)} owned entr${composed.removed === 1 ? 'y' : 'ies'} replaced)`, 'warn')
  }
}
