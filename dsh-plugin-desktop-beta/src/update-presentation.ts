/** The Settings carrier contract (`dshDesktop.updates`) in the vocabulary the upstream
 *  sidebar control renders. The main process owns the real state; this file only renames
 *  phases so the shipped `@deepseek-ai/dsh-client-ui-settings-general` bundle can show the
 *  same "新版本" pill the first-party Desktop does, beside the account button. */
import type { NextUpdateState } from './update-state.ts'

export type DesktopUpdatePhase =
  | 'idle' | 'checking' | 'available' | 'downloading' | 'verifying' | 'installing' | 'ready' | 'error'

export type DesktopUpdateFailure =
  | 'check' | 'check-network' | 'download' | 'download-network'
  | 'install' | 'install-network' | 'stop-failed' | 'tasks-changed' | 'tasks-unavailable'

/** Public semantic preload fields consumed by the Settings row; it cannot pick artifacts. */
export interface DesktopUpdatePresentation {
  readonly phase: DesktopUpdatePhase
  readonly version?: string
  readonly percent?: number
  readonly failure?: DesktopUpdateFailure
}

/** Optional carrier API, exposed only inside the Desktop document. */
export interface DesktopUpdatesBridge {
  status(): Promise<DesktopUpdatePresentation>
  open(): Promise<void>
  subscribe(listener: (state: DesktopUpdatePresentation) => void): () => void
}

function failureOf(error: NextUpdateState['error']): DesktopUpdateFailure {
  switch (error) {
    case 'service': return 'check'
    case 'download': return 'download'
    // `development`/`unsupported` mean this build cannot install in place; the install copy is the
    // truthful one there, and every other failure belongs to the install step as well.
    default: return 'install'
  }
}

/**
 * Translate one main-process update state into the carrier presentation.
 * @param state - Snapshot taken from `NextUpdates.snapshot()`.
 * @returns The presentation the Settings control renders; `idle` renders nothing.
 */
export function presentUpdate(state: NextUpdateState): DesktopUpdatePresentation {
  const version = state.version === undefined ? {} : { version: state.version }
  switch (state.phase) {
    case 'checking': return { phase: 'checking' }
    case 'available': return { phase: 'available', ...version }
    case 'downloading': {
      const percent = state.total ? Math.min(100, Math.floor((state.received ?? 0) / state.total * 100)) : undefined
      return { phase: 'downloading', ...version, ...(percent === undefined ? {} : { percent }) }
    }
    // `preparing` validates the downloaded installer against the release; `verifying` is that step.
    case 'preparing': return { phase: 'verifying', ...version }
    case 'ready': return { phase: 'ready', ...version }
    case 'installing': return { phase: 'installing', ...version }
    case 'error': return { phase: 'error', ...version, failure: failureOf(state.error) }
    // `idle` and `current` have no label upstream, so an up-to-date build shows no pill.
    default: return { phase: 'idle' }
  }
}