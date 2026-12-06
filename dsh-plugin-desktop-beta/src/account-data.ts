// TripBuddy: conversations belong to the account that held them.
//
// The Host keeps session logs under `<home>/sessions` and the workspace registry, the session
// caches and the market registry under `<home>/storages`, keyed by workspace folder rather than
// by account — on a shared machine the next account to sign in could open the previous one's
// conversations from the sidebar. The roots are configuration (`session-persistence-jsonl` and
// `storage-json` read `config.root` once, at composition), so the shell points them at a
// per-account directory: the account's directory name rides in the Host environment as
// `TRIPBUDDY_USER`, which the Host re-reads on every restart (a change of account is one).
//
// Nothing here evaluates YAML or talks to the Host. The shell writes the overlay, moves what
// earlier versions kept in the shared roots, and the Host does the rest.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

/** Environment variable the Host reads; it holds a directory name, never the username itself when
 *  the username is not a safe lowercase path segment. */
export const ACCOUNT_ENV = 'TRIPBUDDY_USER'
/** Profile-overlay entries whose `root` follows the account. */
export const ACCOUNT_DATA_IDS: readonly string[] = ['session-persistence-jsonl', 'storage-json']
/** Units of the shared storage root that belong to an account. */
const LEGACY_STORAGE_ITEMS: readonly string[] = ['workspace.json', 'session_projcache', 'community_market']
/** Written once the shared roots hold nothing of this account's, so later starts do not rescan. */
const LEGACY_MARKER = '.legacy-migrated'

/** The directory an account's data lives in: the username when it already is a safe path segment,
 *  otherwise a stable digest — accounts must neither collide (`a+b` and `a_b`) nor be told apart
 *  by a case-insensitive filesystem (`Admin` and `admin`). */
export function accountDirectoryName(username: string): string {
  return /^[a-z0-9][a-z0-9._-]{0,63}$/.test(username) ? username : `u-${createHash('sha256').update(username).digest('hex').slice(0, 16)}`
}

function accountRoot(kind: 'sessions' | 'storages'): string {
  return `process.env.${ACCOUNT_ENV} ? dshHomePath('accounts', process.env.${ACCOUNT_ENV}, '${kind}') : dshHomePath('${kind}')`
}

/** The overlay entries that move both roots under the account's directory, as patch-list lines.
 *  A Host without `TRIPBUDDY_USER` (the dsh CLI, a session that predates the switch) keeps the
 *  shared roots, so no conversation becomes unreachable. */
export function accountDataOverlay(): string[] {
  return [
    '# TripBuddy: conversations, their caches and the workspace registry belong to the signed-in',
    '# account. The shell parks the account directory in TRIPBUDDY_USER; without it the shared',
    '# roots of earlier versions stay in use.',
    '- id: session-persistence-jsonl',
    '  config:',
    `    root: !!js "${accountRoot('sessions')}"`,
    '- id: storage-json',
    '  config:',
    `    root: !!js "${accountRoot('storages')}"`,
  ]
}

export interface LegacyClaim {
  /** Shared items moved into the account's directory, by name. */
  readonly moved: readonly string[]
  /** Items the account already had a copy of; the shared one is left where it is. */
  readonly skipped: readonly string[]
  /** Items that could not move right now (a file still open); the next start retries. */
  readonly pending: readonly string[]
  /** Whether the shared roots hold nothing this account still has to claim. */
  readonly claimed: boolean
}

function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory() } catch { return false }
}

/**
 * Give the account what earlier versions kept in the shared roots: every project directory of
 * `<home>/sessions`, and the workspace registry, the session cache and the market registry of
 * `<home>/storages`. The first account to start the Host after the update claims them, whole
 * directories by rename, so nothing is copied or deleted. Call it before the Host starts: it
 * holds these files open while it runs.
 */
export function claimLegacyAccountData(home: string, account: string): LegacyClaim {
  const moved: string[] = []
  const skipped: string[] = []
  const pending: string[] = []
  const accountRoot = join(home, 'accounts', account)
  const marker = join(accountRoot, LEGACY_MARKER)
  if (existsSync(marker)) return { moved, skipped, pending, claimed: true }
  const moves: Array<[from: string, to: string]> = []
  const legacySessions = join(home, 'sessions')
  if (isDirectory(legacySessions)) {
    for (const entry of readdirSync(legacySessions)) {
      if (isDirectory(join(legacySessions, entry))) moves.push([join(legacySessions, entry), join(accountRoot, 'sessions', entry)])
    }
  }
  for (const name of LEGACY_STORAGE_ITEMS) {
    const from = join(home, 'storages', name)
    if (existsSync(from)) moves.push([from, join(accountRoot, 'storages', name)])
  }
  for (const [from, to] of moves) {
    if (existsSync(to)) { skipped.push(basename(from)); continue }
    try {
      mkdirSync(dirname(to), { recursive: true })
      renameSync(from, to)
      moved.push(basename(from))
    } catch {
      // A directory a still-running process holds stays put; claiming it is retried on the next start.
      pending.push(basename(from))
    }
  }
  // Only an item that has yet to move brings the next start back here.
  if (pending.length === 0) {
    mkdirSync(accountRoot, { recursive: true })
    writeFileSync(marker, `${new Date().toISOString()}\n`, { encoding: 'utf8', mode: 0o600 })
  }
  return { moved, skipped, pending, claimed: pending.length === 0 }
}
