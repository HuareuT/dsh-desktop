import type { CatalogAdapter, CatalogFetchContext } from '../contracts/types.js'
import { standardHttpAdapter } from './standard-http.js'

/**
 * TripBuddy private catalog adapter.
 *
 * Our backend speaks the standard catalog protocol (manifest.json + /v1/plugins),
 * so this adapter delegates to `standardHttpAdapter`. The only difference from a
 * user-added standard source is mechanical: built-in records carry no manifestUrl
 * by contract (validate.ts requires exactly one of manifestUrl/builtInProviderKey),
 * while the standard adapter needs one to fetch. We pin the manifest URL here and
 * inject it into the fetch context before delegating — mirroring how the upstream
 * partnership adapters keep their endpoints internal.
 */

export const TRIPBUDDY_KEY = 'tripbuddy'
export const TRIPBUDDY_MANIFEST_URL = 'https://work.tipsmuseum.com/manifest.json'
export const TRIPBUDDY_ENDPOINT = TRIPBUDDY_MANIFEST_URL
export const TRIPBUDDY_PROVIDER_ID = 'dev.tripbuddy.market'
/** Version index served next to the catalog: updates are answered here, never from npm. */
export const TRIPBUDDY_PACKAGE_INDEX_URL = 'https://work.tipsmuseum.com/packages/index.json'
export const TRIPBUDDY_ADAPTER_ID = 'market.tripbuddy-v1'

export const tripbuddyAdapter: CatalogAdapter = {
  adapterId: TRIPBUDDY_ADAPTER_ID,
  async fetch(queryValue, context) {
    const pinnedContext: CatalogFetchContext = {
      ...context,
      source: { ...context.source, manifestUrl: TRIPBUDDY_MANIFEST_URL },
    }
    return await standardHttpAdapter.fetch(queryValue, pinnedContext)
  },
}
