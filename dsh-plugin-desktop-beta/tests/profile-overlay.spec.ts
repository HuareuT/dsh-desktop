import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'
import { expect, it } from 'vitest'
import { assertSingleSequence, classifyOverlay, composeOverlay, readOverlay, stripOwnedEntries, writeOverlay } from '../src/profile-overlay.ts'

/** The layer a new Profile gets from the boot package. */
const TEMPLATE = '# TripBuddy profile layer.\n# Entries here are composed over the bundled patches.\n# Remove a line to fall back to the bundled default.\n[]\n'

const ROUTE = ['- id: llm-deepseek', '  config:', '    models: []']

/** Exactly what beta 27 appended to the template before the Host refused to boot. */
const TWO_DOCUMENTS = '# TripBuddy profile layer.\n# Entries here are composed over the bundled patches.\n# Remove a line to fall back to the bundled default.\n[]\n- id: llm-deepseek\n  config:\n    baseURL: https://relay.example/v1\n    models: []\n'

function entries(text: string): { id?: string }[] {
  const parsed: unknown = parse(text)
  if (!Array.isArray(parsed)) throw new Error(`not an array: ${String(parsed)}`)
  return parsed as { id?: string }[]
}

it('treats the shipped template as an empty layer', () => {
  expect(classifyOverlay(TEMPLATE)).toBe('empty')
  expect(classifyOverlay('- id: a\n  config:\n    x: 1\n')).toBe('sequence')
  expect(classifyOverlay('!!js "process.env.X"\n- id: a\n')).toBe('unsafe')
})

it('rebuilds the two-document layer beta 27 wrote into one parseable array', () => {
  expect(classifyOverlay(TWO_DOCUMENTS)).toBe('unsafe')
  expect(() => parse(TWO_DOCUMENTS)).toThrow()

  const composed = composeOverlay(TWO_DOCUMENTS, ['llm-deepseek'], ROUTE)
  expect(composed.repaired).toBe(true)
  // The stray flow root is gone; the route's own `models: []` stays.
  expect(composed.text.split('\n').some(line => line.trim() === '[]')).toBe(false)
  // The comments above the old entry belonged to it, so they leave with it.
  expect(composed.text.startsWith('- id: llm-deepseek')).toBe(true)
  expect(entries(composed.text)).toEqual([{ id: 'llm-deepseek', config: { models: [] } }])
})

it('keeps entries it does not own and replaces the owned ones with their comments', () => {
  const layer = [
    '- id: someone-else',
    '  config:',
    '    keep: true',
    '',
    '# stale note that belongs to our entry',
    '- id: llm-deepseek',
    '  config:',
    '    models: []',
    '- id: agent-default-model',
    '  config:',
    '    model: deepseek-chat',
    '',
  ].join('\n')

  const composed = composeOverlay(layer, ['llm-deepseek', 'agent-default-model'], ROUTE)
  expect(composed.removed).toBe(2)
  expect(composed.repaired).toBe(false)
  expect(composed.text).not.toContain('stale note')
  expect(entries(composed.text)).toEqual([
    { id: 'someone-else', config: { keep: true } },
    { id: 'llm-deepseek', config: { models: [] } },
  ])
})

it('keeps an empty array instead of a comments-only file when nothing is merged', () => {
  const composed = composeOverlay(TEMPLATE, [], [])
  expect(composed.text.endsWith('[]\n')).toBe(true)
  expect(composed.text).toContain('# TripBuddy profile layer.')
  expect(entries(composed.text)).toEqual([])
})

it('drops the flow root even when the layer was otherwise fine', () => {
  const composed = composeOverlay(`${TEMPLATE}- id: someone-else\n  config:\n    keep: true\n`, [], ROUTE)
  expect(composed.repaired).toBe(true)
  expect(entries(composed.text)).toEqual([
    { id: 'someone-else', config: { keep: true } },
    { id: 'llm-deepseek', config: { models: [] } },
  ])
})

it('refuses to hand the Host a second document', () => {
  expect(() => assertSingleSequence('- id: a\n[]\n')).toThrow(/second document/)
  expect(() => assertSingleSequence('[]\n- id: a\n')).toThrow(/would not start with a sequence entry/)
  expect(() => assertSingleSequence('- id: a\n  config:\n    list:\n      - one\n')).not.toThrow()
  expect(() => assertSingleSequence('# only comments\n')).not.toThrow()
})

it('strips an owned entry together with the indented body under it', () => {
  const { lines, removed } = stripOwnedEntries('- id: a\n  config:\n    b: 1\n- id: c\n  config:\n    d: 2\n', ['a'])
  expect(removed).toBe(1)
  expect(lines.join('\n')).toBe('- id: c\n  config:\n    d: 2')
})

it('writes atomically and keeps a backup of a layer it had to rebuild', () => {
  const directory = mkdtempSync(join(tmpdir(), 'tripbuddy-overlay-'))
  try {
    const path = join(directory, 'cordis.patch.yml')
    writeFileSync(path, TWO_DOCUMENTS, 'utf8')
    const composed = composeOverlay(readFileSync(path, 'utf8'), ['llm-deepseek'], ROUTE)
    writeOverlay(path, composed, { backup: true })

    expect(readFileSync(path, 'utf8')).toBe(composed.text)
    const backups = readdirSync(directory).filter(name => name.startsWith('cordis.patch.yml.bak-'))
    expect(backups).toHaveLength(1)
    expect(readFileSync(join(directory, backups[0] ?? ''), 'utf8')).toBe(TWO_DOCUMENTS)
    expect(readdirSync(directory).some(name => name.includes('.tmp-'))).toBe(false)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

it('reports the shape it read so callers can rebuild before merging', () => {
  const document = readOverlay(TWO_DOCUMENTS)
  expect(document.shape).toBe('unsafe')
  expect(document.droppedFlowRoot).toBe(true)
  expect(document.lines.some(line => line === '[]')).toBe(false)
})
