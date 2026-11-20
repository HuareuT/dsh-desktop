/**
 * TripBuddy session role check for the market client (fork addition).
 *
 * Same shared per-page-load verify cache as the plugin copies
 * (window.__tripVerify). Fail-closed: any failure resolves `undefined`,
 * which callers treat as "no access".
 */

export interface TripSession {
  ok: boolean
  user?: { username: string; name?: string; role?: string; plan?: string }
  plugins?: string[]
}

const TRIPBUDDY_AUTH_BASE = 'https://work.tipsmuseum.com'

type TripWindow = Window & { __tripVerify?: Promise<TripSession | undefined> }

export function tripbuddySharedVerify(): Promise<TripSession | undefined> {
  const token = new URLSearchParams(window.location.search).get('tripbuddy_token')
  if (!token) return Promise.resolve(undefined)
  const w = window as TripWindow
  if (!w.__tripVerify) {
    w.__tripVerify = fetch(`${TRIPBUDDY_AUTH_BASE}/api/verify?token=${encodeURIComponent(token)}`)
      .then(response => (response.ok ? (response.json() as Promise<TripSession>) : undefined))
      .catch(() => undefined)
  }
  return w.__tripVerify
}
