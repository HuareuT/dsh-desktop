/**
 * Shared TripBuddy session verification.
 *
 * Mechanism A gates (admin console, account menu, profile management, desktop
 * settings) each need the verify result; this helper issues ONE request per
 * page load and caches the promise on `window`, so every consumer shares it.
 * Fail-closed: any failure resolves `undefined`, which every caller treats as
 * "no access".
 */

export interface TripSession {
  ok: boolean
  user?: { username: string; name?: string; role?: string; plan?: string }
  plugins?: string[]
}

declare global {
  interface Window { __tripVerify?: Promise<TripSession | undefined> }
}

export const TRIPBUDDY_AUTH_BASE = 'https://work.tipsmuseum.com'

export function tripbuddySharedVerify(): Promise<TripSession | undefined> {
  const token = new URLSearchParams(window.location.search).get('tripbuddy_token')
  if (!token) return Promise.resolve(undefined)
  if (!window.__tripVerify) {
    window.__tripVerify = fetch(`${TRIPBUDDY_AUTH_BASE}/api/verify?token=${encodeURIComponent(token)}`)
      .then(response => (response.ok ? (response.json() as Promise<TripSession>) : undefined))
      .catch(() => undefined)
  }
  return window.__tripVerify
}

