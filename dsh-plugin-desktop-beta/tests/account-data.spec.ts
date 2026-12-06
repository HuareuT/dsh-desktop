import { mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'
import { expect, it } from 'vitest'
import { ACCOUNT_DATA_IDS, accountDataOverlay, accountDirectoryName, claimLegacyAccountData } from '../src/account-data.ts'
import { composeOverlay } from '../src/profile-overlay.ts'

/** The layer a new Profile gets from the boot package. */
const TEMPLATE = '# TripBuddy profile layer.\n# Entries here are composed over the bundled patches.\n[]\n'

/** Read a layer the way the Host does, keeping `!!js` scalars as their source text (the plain
 *  reader falls back to the scalar when it does not know the tag). */
function layer(text: string): { id?: string; config?: { root?: string } }[] {
  const parsed: unknown = parse(text, { customTags: [{ tag: '!!js', resolve: (source: string) => ({ __jsExpr: source }) }] })
  if (!Array.isArray(parsed)) throw new Error(`not an array: ${String(parsed)}`)
  return (parsed as { id?: string; config?: { root?: unknown } }[]).map(entry => {
    const root = entry.config?.root
    return {
      id: entry.id,
      config: entry.config === undefined ? undefined : { root: typeof root === 'string' ? root : (root as { __jsExpr?: string } | undefined)?.__jsExpr },
    }
  })
}

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'tb-account-data-'))
}

it('names an account directory after the username only when that is a safe path segment', () => {
  expect(accountDirectoryName('demo')).toBe('demo')
  expect(accountDirectoryName('zhang.zuxian_01')).toBe('zhang.zuxian_01')
  // Uppercase, separators that collide on a case-insensitive filesystem, and anything else
  // all land on a digest that is stable and distinct.
  expect(accountDirectoryName('Admin')).toMatch(/^u-[0-9a-f]{16}$/)
  expect(accountDirectoryName('a+b')).not.toBe(accountDirectoryName('a_b'))
  expect(accountDirectoryName('a+b')).toBe(accountDirectoryName('a+b'))
  expect(accountDirectoryName('../escape')).toMatch(/^u-[0-9a-f]{16}$/)
})

it('writes both roots as one layer entry each and composes idempotently', () => {
  const composed = composeOverlay(TEMPLATE, ACCOUNT_DATA_IDS, accountDataOverlay())
  // A template's own heading belongs to no entry and goes with the first write; from then on
  // composing again changes nothing, so a start that rewrites the layer is a quiet no-op.
  const written = composeOverlay(composed.text, ACCOUNT_DATA_IDS, accountDataOverlay()).text
  expect(composeOverlay(written, ACCOUNT_DATA_IDS, accountDataOverlay()).text).toBe(written)
  const entries = layer(written)
  expect(entries.map(entry => entry.id)).toEqual(['session-persistence-jsonl', 'storage-json'])
  expect(entries[0]?.config?.root).toContain("process.env.TRIPBUDDY_USER ? dshHomePath('accounts', process.env.TRIPBUDDY_USER, 'sessions')")
  expect(entries[0]?.config?.root).toContain(": dshHomePath('sessions')")
  expect(entries[1]?.config?.root).toContain("'storages'")
  // The layer is one document and the template's flow root is gone.
  expect(composed.text.split('\n').some(line => line.trim() === '[]')).toBe(false)
})

it('keeps entries it does not own and replaces an older copy of its own', () => {
  const older = [
    '- id: someone-else',
    '  config:',
    '    keep: true',
    '# TripBuddy: an earlier wording of the same entry.',
    '- id: storage-json',
    '  config:',
    '    root: /somewhere/else',
  ].join('\n') + '\n'
  const composed = composeOverlay(older, ACCOUNT_DATA_IDS, accountDataOverlay())
  const entries = layer(composed.text)
  expect(entries.map(entry => entry.id)).toEqual(['someone-else', 'session-persistence-jsonl', 'storage-json'])
  expect(entries[1]?.config?.root).toContain('TRIPBUDDY_USER')
  expect(composed.removed).toBe(1)
  expect(composed.text).not.toContain('/somewhere/else')
  expect(composed.text).not.toContain('an earlier wording')
})

it('moves what earlier versions kept in the shared roots and never looks again', () => {
  const home = scratch()
  try {
    const put = (path: string, text = 'x') => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text) }
    put(join(home, 'sessions', '--C-workspace--', 'session-a', 'session.v4.jsonl.zstd'))
    put(join(home, 'sessions', '--C-other--', 'session-b', 'session.v4.jsonl.zstd'))
    put(join(home, 'sessions', 'stray.log'))
    put(join(home, 'storages', 'workspace.json'))
    put(join(home, 'storages', 'session_projcache', 'sessions', 'session-a.json'))
    put(join(home, 'storages', 'community_market', 'global.json'))
    put(join(home, 'storages', 'unrelated', 'data.json'))

    const claim = claimLegacyAccountData(home, 'demo')
    expect(claim.claimed).toBe(true)
    expect([...claim.moved].sort()).toEqual(['--C-other--', '--C-workspace--', 'community_market', 'session_projcache', 'workspace.json'])
    // Content travels whole, by rename.
    expect(readFileSync(join(home, 'accounts', 'demo', 'sessions', '--C-workspace--', 'session-a', 'session.v4.jsonl.zstd'), 'utf8')).toBe('x')
    expect(existsSync(join(home, 'accounts', 'demo', 'storages', 'workspace.json'))).toBe(true)
    expect(existsSync(join(home, 'accounts', 'demo', 'storages', 'session_projcache', 'sessions', 'session-a.json'))).toBe(true)
    expect(existsSync(join(home, 'accounts', 'demo', '.legacy-migrated'))).toBe(true)
    // What is not a conversation or its registry stays put.
    expect(existsSync(join(home, 'sessions', 'stray.log'))).toBe(true)
    expect(existsSync(join(home, 'storages', 'unrelated', 'data.json'))).toBe(true)
    expect(existsSync(join(home, 'sessions', '--C-workspace--'))).toBe(false)

    const again = claimLegacyAccountData(home, 'demo')
    expect(again).toEqual({ moved: [], skipped: [], pending: [], claimed: true })
    // A different account has nothing to claim: the shared roots are empty now.
    expect(claimLegacyAccountData(home, 'second')).toEqual({ moved: [], skipped: [], pending: [], claimed: true })
  } finally { rmSync(home, { recursive: true, force: true }) }
})

it('leaves a shared item alone when the account already has it, and retries what is still open', () => {
  const home = scratch()
  try {
    const put = (path: string, text = 'x') => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text) }
    put(join(home, 'sessions', '--C-workspace--', 'session.v4.jsonl.zstd'))
    put(join(home, 'accounts', 'demo', 'sessions', '--C-workspace--', 'mine.zstd'))
    put(join(home, 'storages', 'workspace.json'))

    const claim = claimLegacyAccountData(home, 'demo')
    expect(claim.skipped).toEqual(['--C-workspace--'])
    expect(claim.moved).toEqual(['workspace.json'])
    expect(claim.claimed).toBe(true)
    expect(existsSync(join(home, 'sessions', '--C-workspace--', 'session.v4.jsonl.zstd'))).toBe(true)
  } finally { rmSync(home, { recursive: true, force: true }) }

  const blocked = scratch()
  try {
    const put = (path: string, text = 'x') => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text) }
    put(join(blocked, 'sessions', '--C-workspace--', 'session.v4.jsonl.zstd'))
    put(join(blocked, 'storages', 'workspace.json'))
    // A file where the account's storage directory has to be: the move cannot be made yet.
    put(join(blocked, 'accounts', 'demo', 'storages'))

    const first = claimLegacyAccountData(blocked, 'demo')
    expect(first.moved).toEqual(['--C-workspace--'])
    expect(first.pending).toEqual(['workspace.json'])
    expect(first.claimed).toBe(false)
    expect(existsSync(join(blocked, 'accounts', 'demo', '.legacy-migrated'))).toBe(false)

    rmSync(join(blocked, 'accounts', 'demo', 'storages'))
    const second = claimLegacyAccountData(blocked, 'demo')
    expect(second).toEqual({ moved: ['workspace.json'], skipped: [], pending: [], claimed: true })
  } finally { rmSync(blocked, { recursive: true, force: true }) }
})
