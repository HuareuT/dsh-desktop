import { expect, it } from 'vitest'
import { presentUpdate } from '../src/update-presentation.ts'
import type { NextUpdateState } from '../src/update-state.ts'

it('renders nothing upstream for the states that carry no label', () => {
  expect(presentUpdate({ phase: 'idle', installable: true })).toEqual({ phase: 'idle' })
  // `current` means "already up to date"; the Settings control has no pill for it, matching idle.
  expect(presentUpdate({ phase: 'current', version: '2.0.20-beta.2', installable: true })).toEqual({ phase: 'idle' })
})

it('names the release while it is available, downloading and ready', () => {
  const state: NextUpdateState = { phase: 'available', version: '2.0.20-beta.2', installable: true }
  expect(presentUpdate(state)).toEqual({ phase: 'available', version: '2.0.20-beta.2' })
  expect(presentUpdate({ ...state, phase: 'downloading', received: 512, total: 1024 }))
    .toEqual({ phase: 'downloading', version: '2.0.20-beta.2', percent: 50 })
  // A transport without a total still reports progress, just without a percentage.
  expect(presentUpdate({ ...state, phase: 'downloading', received: 4096 }))
    .toEqual({ phase: 'downloading', version: '2.0.20-beta.2' })
  expect(presentUpdate({ ...state, phase: 'ready' })).toEqual({ phase: 'ready', version: '2.0.20-beta.2' })
})

it('maps validating the installer onto the carrier verifying phase', () => {
  expect(presentUpdate({ phase: 'preparing', version: '2.0.20-beta.2', installable: true }))
    .toEqual({ phase: 'verifying', version: '2.0.20-beta.2' })
})

it('keeps the checking and installing phases version-free', () => {
  expect(presentUpdate({ phase: 'checking', installable: true })).toEqual({ phase: 'checking' })
  expect(presentUpdate({ phase: 'installing', installable: true })).toEqual({ phase: 'installing' })
})

it('carries the failure the copy names', () => {
  const state: NextUpdateState = { phase: 'error', version: '2.0.20-beta.2', installable: true }
  expect(presentUpdate({ ...state, error: 'service' }).failure).toBe('check')
  expect(presentUpdate({ ...state, error: 'download' }).failure).toBe('download')
  // prepare/install mean the downloaded artifact could not be installed; development/unsupported mean
  // this build cannot install in place at all. Both read as the install failure upstream.
  for (const error of ['prepare', 'install', 'development', 'unsupported'] as const) {
    expect(presentUpdate({ ...state, error }).failure).toBe('install')
  }
  expect(presentUpdate({ ...state, error: undefined })).toEqual({ phase: 'error', version: '2.0.20-beta.2', failure: 'install' })
})