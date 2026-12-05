import { randomBytes } from 'node:crypto'
import { lstat, readFile, unlink } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import type {
  BundleInfo,
  ChangeResult,
  InstallBundleOptions,
  ListVersionsOptions,
  ManagementError,
  PluginInfo,
  PluginUpdateResult,
  PluginVersion,
  PluginVersionList,
  Registry,
  UpdateBundleOptions,
} from '@deepseek-ai/dsh-plugin-manager'
import { compare, prerelease, valid } from 'semver'
import type {
  MarketCatalogMetadata,
  MarketInstallableResponse,
  MarketInstallationUpdateCheck,
  MarketInstallationView,
  MarketOperationApplication,
  MarketSourceView,
  MarketUpdateOutcome,
} from '../api-types.js'
import type { CatalogHttpClient } from '../contracts/types.js'
import {
  normalizeGitHubInstallSource,
  type CatalogSnapshot,
  type NormalizedGitHubInstallSource,
} from '../contracts/index.js'
import {
  createGitHubPackageVerifier,
  githubPackageTarget,
  type GitHubPackageVerification,
} from './github.js'
import { manualInstallHints } from './manual.js'

const NPM_REGISTRY_ORIGIN = 'https://registry.npmjs.org'
const PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u
const INSTALL_INTENT_TTL_MS = 5 * 60 * 1000
const CANDIDATE_TTL_MS = 30 * 60 * 1000
const MAX_INTENTS = 256
const MAX_CANDIDATES = 10_000
/** How long a saved selection may keep activating before its pending rows count as a failure. */
const ACTIVATION_GRACE_MS = 5000
const ACTIVATION_POLL_MS = 250
const BLOCKED_PRODUCT_PACKAGES = new Set([
  'dsh-plugin-desktop',
  'dsh-plugin-desktop-beta',
  'dsh-desktop-next',
  'dsh-community-market',
])
/** Bundles Desktop ships and manages on the official Plugins page; the Market lists none of them. */
const DESKTOP_BUILT_IN_BUNDLES = new Set([
  ...BLOCKED_PRODUCT_PACKAGES,
  'dshmarket',
  '@agents-anywhere/dsh-bridge-next',
])
/** DeepSeek's own packages are official plugins whatever the manager's catalog flags say. */
const OFFICIAL_SCOPE = '@deepseek-ai/'

export interface MarketDesktopProfile {
  readonly name: string
  readonly dir: string
}

/**
 * The official profile plugin manager operations the Market delegates every
 * package mutation to. The upstream `pluginManager` service satisfies this
 * interface structurally; tests supply an in-memory implementation.
 */
export interface MarketPluginManager {
  listBundles(): Promise<readonly BundleInfo[]>
  listPlugins(): Promise<readonly PluginInfo[]>
  installBundle(spec: string, options?: InstallBundleOptions): Promise<ChangeResult>
  setBundleEnabled(name: string, enabled: boolean): Promise<ChangeResult>
  removeBundle(name: string): Promise<ChangeResult>
  /** Offered from DSH 0.2.2 on, with `updateBundle`; without both, the Market offers no updates. */
  listVersions?(name: string, options?: ListVersionsOptions, signal?: AbortSignal): Promise<PluginVersionList>
  updateBundle?(name: string, version: string, options?: UpdateBundleOptions): Promise<PluginUpdateResult>
}

/** A manager that lists and installs newer published versions. */
type VersionedMarketPluginManager = MarketPluginManager & Required<Pick<MarketPluginManager, 'listVersions' | 'updateBundle'>>

export interface MarketInstallPreview {
  readonly intent: string
  readonly action: 'install'
  readonly profileName: string
  readonly packageName: string
  readonly version: string
  readonly displayName: string
  readonly expiresAt: string
}

export interface MarketUninstallPreview {
  readonly intent: string
  readonly action: 'uninstall'
  readonly profileName: string
  readonly packageName: string
  readonly version?: string
  /** Set when the package is installed from a folder on this machine, which an uninstall leaves as it is. */
  readonly localSource?: string
  readonly displayName: string
  readonly expiresAt: string
}

export interface MarketUpdatePreview {
  readonly intent: string
  readonly action: 'update'
  readonly profileName: string
  readonly packageName: string
  readonly fromVersion: string
  readonly version: string
  readonly registry: Registry
  readonly displayName: string
  readonly expiresAt: string
}

export interface MarketInstallResult {
  readonly packageName: string
  readonly version: string
  readonly application: MarketOperationApplication
}

export interface MarketUninstallResult {
  readonly packageName: string
  readonly application: MarketOperationApplication
}

export interface MarketUpdateResult {
  readonly packageName: string
  readonly fromVersion: string
  readonly version: string
  readonly outcome: MarketUpdateOutcome
  readonly application?: MarketOperationApplication
  readonly details?: string
}

export interface MarketToggleResult {
  readonly packageName: string
  readonly enabled: boolean
  readonly application: MarketOperationApplication
}

export type MarketOperationResult =
  | ({ readonly action: 'install' } & MarketInstallResult)
  | ({ readonly action: 'uninstall' } & MarketUninstallResult)
  | ({ readonly action: 'update' } & MarketUpdateResult)

export type MarketInstallErrorCode =
  | 'invalid-request'
  | 'not-available'
  | 'conflict'
  | 'intent-expired'
  | 'verification-failed'
  | 'operation-failed'
  | 'persistence-failed'

/** Error whose message is safe to return through the loopback API. */
export class MarketInstallError extends Error {
  constructor(
    readonly code: MarketInstallErrorCode,
    message: string,
    readonly details?: string,
  ) {
    super(message)
    this.name = 'MarketInstallError'
  }
}

interface InstallCandidate {
  readonly key: string
  readonly sourceRecordId: string
  readonly providerId: string
  readonly itemId: string
  readonly displayName: string
  readonly packageName?: string
  readonly source?: NormalizedGitHubInstallSource
  /** Self-hosted tarball: the catalog names a URL instead of an npm coordinate. */
  readonly tarball?: {
    readonly url: string
    readonly version?: string
    readonly integrity?: string
  }
  readonly savedAt: number
}

interface InstallIntent {
  readonly kind: 'install'
  readonly candidate: InstallCandidate
  readonly verification: MarketPackageVerification
  readonly profile: MarketDesktopProfile
  readonly expiresAt: number
}

interface UninstallIntent {
  readonly kind: 'uninstall'
  readonly packageName: string
  readonly displayName: string
  readonly profile: MarketDesktopProfile
  readonly expiresAt: number
}

interface UpdateIntent {
  readonly kind: 'update'
  readonly packageName: string
  readonly from: string
  readonly to: string
  /** The registry that listed the target; the manager checks and installs it there first. */
  readonly registry: Registry
  readonly profile: MarketDesktopProfile
  readonly expiresAt: number
}

type MarketIntent = InstallIntent | UninstallIntent | UpdateIntent

export interface MarketNpmPackageVerifier {
  verify(
    candidate: Pick<InstallCandidate, 'packageName'>,
    signal: AbortSignal,
  ): Promise<MarketNpmPackageVerification>
}

export interface MarketNpmPackageVerification {
  readonly version: string
}

export interface MarketPackageVerification extends MarketNpmPackageVerification {
  readonly packageName?: string
  readonly source?: NormalizedGitHubInstallSource
}

export interface MarketInstallCandidateInput {
  readonly packageName?: string
  readonly source?: NormalizedGitHubInstallSource
  readonly tarball?: {
    readonly url: string
    readonly version?: string
    readonly integrity?: string
  }
}

export interface MarketPackageVerifier {
  verify(candidate: MarketInstallCandidateInput, signal: AbortSignal): Promise<MarketPackageVerification>
}

export interface MarketInstallServiceOptions {
  readonly now?: () => number
  readonly intentTtlMs?: number
  readonly candidateTtlMs?: number
  readonly maxIntents?: number
  readonly maxCandidates?: number
  /** How long a saved selection may keep activating before its pending rows count as a failure. */
  readonly activationGraceMs?: number
  /** How often the activation of a saved selection is re-read during the grace period. */
  readonly activationPollMs?: number
  /** Receives bounded package-manager failures for the Desktop persistent log. */
  readonly logFailure?: (message: string) => void
  /**
   * TripBuddy: packages installed from a self-hosted tarball URL have no npm
   * registry to ask about newer versions. This index (served next to the catalog)
   * answers the update check instead, so the whole pipeline stays off npm.
   */
  readonly hostedPackageIndexUrl?: string
}

function stableExactVersion(value: unknown): value is string {
  return typeof value === 'string'
    && valid(value, { loose: false }) === value
    && prerelease(value, { loose: false }) === null
}

function safePackageName(value: unknown): value is string {
  return typeof value === 'string' && PACKAGE_NAME_PATTERN.test(value)
}

function marketManagedPackage(value: string): boolean {
  return !BLOCKED_PRODUCT_PACKAGES.has(value)
}

/**
 * Where a dependency spec points at a folder on this machine — a `link:` or `file:` directory — rather than at a
 * registry, a hosted tarball or an archive. No package file owns such an install: the folder is the developer's.
 */
function localDependencyFolder(spec: unknown, profileDir: string): string | undefined {
  if (typeof spec !== 'string') return undefined
  const match = /^(?:link|file):(.+)$/i.exec(spec)
  if (match === null || /\.(?:tgz|tar\.gz|tar|zip)$/i.test(match[1]!)) return undefined
  const target = match[1]!
  return isAbsolute(target) ? target : resolve(profileDir, target)
}

function candidateKey(sourceRecordId: string, itemId: string): string {
  return `${sourceRecordId}\0${itemId}`
}

function opaqueToken(): string {
  return randomBytes(32).toString('base64url')
}

function safeBundlePatch(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512 || value.includes('\0')) return false
  const path = value.startsWith('./') ? value.slice(2) : value
  return path.length > 0
    && !path.startsWith('/')
    && !path.includes('\\')
    && path.split('/').every(segment => segment.length > 0 && segment !== '.' && segment !== '..' && !segment.includes(':'))
}

/** Resolve npm `latest` and confirm only the minimum DSH package shape. */
export function createNpmRegistryVerifier(http: CatalogHttpClient): MarketNpmPackageVerifier {
  return {
    async verify(candidate, signal) {
      if (
        !safePackageName(candidate.packageName)
        || !marketManagedPackage(candidate.packageName)
      ) {
        throw new MarketInstallError('verification-failed', 'The plugin package target is invalid.')
      }
      const url = `${NPM_REGISTRY_ORIGIN}/${encodeURIComponent(candidate.packageName)}/latest`
      let response
      try {
        response = await http.getJson(url, signal, { allowedOrigin: NPM_REGISTRY_ORIGIN })
      } catch {
        throw new MarketInstallError('verification-failed', 'The plugin package could not be verified with npm.')
      }
      let finalOrigin: string
      try { finalOrigin = new URL(response.finalUrl).origin }
      catch { throw new MarketInstallError('verification-failed', 'The npm verification response was invalid.') }
      const metadata = response.value
      if (
        finalOrigin !== NPM_REGISTRY_ORIGIN
        || metadata === null
        || typeof metadata !== 'object'
        || Array.isArray(metadata)
      ) {
        throw new MarketInstallError('verification-failed', 'The npm verification response was invalid.')
      }
      const manifest = metadata as Record<string, unknown>
      if (manifest.name !== candidate.packageName || !stableExactVersion(manifest.version)) {
        throw new MarketInstallError('verification-failed', 'The npm package identity did not match the catalog.')
      }
      const dsh = manifest.dsh
      const bundle = dsh !== null && typeof dsh === 'object' && !Array.isArray(dsh)
        ? (dsh as Record<string, unknown>).bundle
        : undefined
      const patch = bundle !== null && typeof bundle === 'object' && !Array.isArray(bundle)
        ? (bundle as Record<string, unknown>).patch
        : undefined
      if (!safeBundlePatch(patch)) {
        throw new MarketInstallError('verification-failed', 'The npm package does not declare a valid DSH bundle.')
      }
      return { version: manifest.version }
    },
  }
}

/** Combine the stable npm verifier and the pinned GitHub manifest verifier. */
/** Self-hosted tarball verification.
 *
 *  There is no registry to ask: the coordinate arrived inside a catalog that was already
 *  fetched from a verified HTTPS provider under the same trust root, and the bytes are
 *  served by that provider. What we still enforce here is the shape — absolute HTTPS URL,
 *  no credentials, no fragment — plus an explicit stable version, so a catalog cannot
 *  smuggle in a `file:`/`http:` target or an unpinned build.
 */
function tarballVerification(candidate: MarketInstallCandidateInput): MarketPackageVerification {
  const tarball = candidate.tarball
  if (tarball === undefined) throw new MarketInstallError('verification-failed', 'The plugin tarball is missing.')
  let url: URL
  try { url = new URL(tarball.url) } catch {
    throw new MarketInstallError('verification-failed', 'The plugin tarball URL is invalid.')
  }
  if (url.protocol !== 'https:') {
    throw new MarketInstallError('verification-failed', 'The plugin tarball must be served over HTTPS.')
  }
  if (url.username !== '' || url.password !== '') {
    throw new MarketInstallError('verification-failed', 'The plugin tarball URL must not carry credentials.')
  }
  if (url.hash !== '') {
    throw new MarketInstallError('verification-failed', 'The plugin tarball URL must not carry a fragment.')
  }
  if (!url.pathname.toLowerCase().endsWith('.tgz')) {
    throw new MarketInstallError('verification-failed', 'The plugin tarball URL must point at a .tgz file.')
  }
  if (tarball.version === undefined || !stableExactVersion(tarball.version)) {
    throw new MarketInstallError('verification-failed', 'The catalog must pin a stable version for the plugin tarball.')
  }
  if (candidate.packageName === undefined || !safePackageName(candidate.packageName)) {
    throw new MarketInstallError('verification-failed', 'The plugin package name is invalid.')
  }
  return { version: tarball.version, packageName: candidate.packageName }
}

export function createMarketPackageVerifier(
  http: CatalogHttpClient,
): MarketPackageVerifier {
  const npm = createNpmRegistryVerifier(http)
  return {
    async verify(candidate, signal) {
      if (candidate.tarball !== undefined) {
        return tarballVerification(candidate)
      }
      if (candidate.source !== undefined) {
        try {
          const verification: GitHubPackageVerification = await createGitHubPackageVerifier(http)
            .verify(candidate.source, signal)
          return verification
        } catch (cause) {
          signal.throwIfAborted()
          throw new MarketInstallError(
            'verification-failed',
            cause instanceof Error ? cause.message : 'The GitHub package could not be verified.',
          )
        }
      }
      if (candidate.packageName === undefined) {
        throw new MarketInstallError('verification-failed', 'The plugin install source is incomplete.')
      }
      return await npm.verify({ packageName: candidate.packageName }, signal)
    },
  }
}

/** Whether the official manager already holds the package: declared, selected, or shipped by the installation. */
function bundleKnown(bundle: BundleInfo): boolean {
  return bundle.installed || bundle.enabled || bundle.availability === 'installation'
}

/**
 * Whether the Installed view lists a bundle: a community plugin the profile
 * declares or selects. Official bundles, bundles the installation ships,
 * DeepSeek's own scope, and Desktop's built-in bundles are managed on the
 * official Plugins page and stay out of the Market; absent on-demand catalog
 * entries and unselected shipped bundles are not part of the profile at all.
 */
function marketListedBundle(bundle: BundleInfo): boolean {
  return !bundle.official
    && bundle.availability !== 'installation'
    && !bundle.name.startsWith(OFFICIAL_SCOPE)
    && !DESKTOP_BUILT_IN_BUNDLES.has(bundle.name)
    && (bundle.installed || bundle.enabled)
}

/**
 * Project one official bundle onto the Installed view, or nothing for a bundle
 * the Market does not list. Actions follow the manager's flags: a bundle it
 * protects is read-only, and a bundle it cannot read can be switched off but not on.
 * @param updates Whether the manager lists and installs newer versions; DSH releases before 0.2.2 do not.
 */
export function marketInstallationView(bundle: BundleInfo, updates = false): MarketInstallationView | undefined {
  if (!marketListedBundle(bundle)) return undefined
  const editable = bundle.readOnlyReason === undefined
  return {
    kind: 'profile',
    packageName: bundle.name,
    ...(bundle.version === undefined ? {} : { version: bundle.version }),
    enabled: bundle.enabled,
    installed: bundle.installed,
    // A bundle the Host cannot read can still be switched off, never on.
    toggleable: editable && (bundle.enabled || bundle.error === undefined),
    removable: editable && bundle.removable,
    // Releases before 0.2.2 report no `updatable` flag.
    updatable: updates && editable && bundle.updatable === true,
    ...(bundle.error === undefined ? {} : { error: bundle.error.code }),
  }
}

/** A version listing the registries answered. */
type ListedVersions = Extract<PluginVersionList, { status: 'listed' }>

/** A version listing no registry answered. */
type UnlistedVersions = Extract<MarketInstallationUpdateCheck, { status: 'failed' }>

/**
 * The version an update installs, as the official Plugins page picks it: the newest listed version that declares a
 * bundle, accepts the running DSH version, and is neither deprecated nor a prerelease.
 */
function updateCandidate(list: ListedVersions): PluginVersion | undefined {
  return list.versions.find(version => version.bundle
    && version.incompatible === undefined
    && version.deprecated === undefined
    && !version.prerelease)
}

/** Summarize a version listing the way the official Plugins page summarizes its version check. */
function updateCheck(list: ListedVersions): MarketInstallationUpdateCheck {
  const candidate = updateCandidate(list)
  if (candidate !== undefined) {
    return {
      status: 'available',
      installed: list.installed,
      version: candidate.version,
      ...(candidate.publishedAt === undefined ? {} : { publishedAt: candidate.publishedAt }),
    }
  }
  if (list.versions.length === 0) return { status: 'latest', installed: list.installed }
  const blocked = list.versions.find(version => !version.prerelease && version.incompatible !== undefined)?.incompatible
  return blocked === undefined
    ? { status: 'none-installable', installed: list.installed }
    : {
        status: 'blocked',
        installed: list.installed,
        version: blocked.version,
        requirements: blocked.requirements,
        runtimeVersion: blocked.runtimeVersion,
      }
}

/** Whether a change result left its operation undone. */
function failedChange(result: ChangeResult): boolean {
  return result.application === 'failed' || result.application === 'cancelled'
}

/** The diagnostics, bounded pnpm output, and pending build scripts of failed changes, each distinct section once. */
function changeDetails(...results: readonly ChangeResult[]): string {
  const sections = results.flatMap(result => [
    result.error?.diagnostic ?? '',
    result.packageResult?.output ?? '',
    result.pendingBuilds === undefined || result.pendingBuilds.length === 0
      ? ''
      : `pending build scripts: ${result.pendingBuilds.join(', ')}`,
  ]).map(section => section.trim()).filter(section => section.length > 0)
  // The manager's diagnostic for a failed pnpm run is often that run's whole output.
  return [...new Set(sections)].join('\n\n')
}

/** A safe sentence for the management refusal codes the official manager reports. */
function managementMessage(error: ManagementError | undefined): string | undefined {
  switch (error?.code) {
    case undefined: return undefined
    case 'incompatible-version': {
      const named = (error.incompatible ?? []).map(plugin => `${plugin.name}@${plugin.version}`).join(', ')
      return `The plugin is not compatible with the running DSH version${named === '' ? '' : ` (${named})`}.`
    }
    case 'already-installed': return 'This plugin is already managed by the active profile.'
    case 'not-bundle': return 'The package does not declare a DSH plugin bundle.'
    case 'ambiguous-install': return 'The package manager changed more than one dependency, so the installed plugin could not be identified.'
    case 'not-removable': return 'This plugin cannot be removed by the plugin manager.'
    case 'stop-profile': return 'This plugin started the current process. Stop DSH before removing it.'
    case 'bundle-in-use': return 'This plugin is still running and could not be unloaded.'
    case 'management-required': return 'This plugin is part of the plugin management components and cannot be changed here.'
    case 'unaddressable':
    case 'unknown-plugin': return 'The plugin manager could not address this plugin.'
    case 'invalid-spec': return 'The plugin manager rejected the install target.'
    case 'stale-approval': return 'The build-script approval is no longer current.'
    case 'operation-error': return undefined
    default: return undefined
  }
}

/** Host-owned package workflow over the official plugin manager. No provider command or Renderer package spec crosses this boundary. */
export class MarketInstallService {
  private readonly candidates = new Map<string, InstallCandidate>()
  private readonly intents = new Map<string, MarketIntent>()
  private readonly now: () => number
  private readonly intentTtlMs: number
  private readonly candidateTtlMs: number
  private readonly maxIntents: number
  private readonly maxCandidates: number
  private readonly activationGraceMs: number
  private readonly activationPollMs: number
  private readonly logFailure: ((message: string) => void) | undefined
  private readonly hostedPackageIndexUrl: string | undefined
  private readonly generation = new AbortController()
  private operationActive = false
  private closed = false

  constructor(
    private readonly currentProfile: () => MarketDesktopProfile,
    private readonly manager: MarketPluginManager,
    private readonly verifier: MarketPackageVerifier,
    options: MarketInstallServiceOptions = {},
  ) {
    this.now = options.now ?? Date.now
    this.intentTtlMs = options.intentTtlMs ?? INSTALL_INTENT_TTL_MS
    this.candidateTtlMs = options.candidateTtlMs ?? CANDIDATE_TTL_MS
    this.maxIntents = options.maxIntents ?? MAX_INTENTS
    this.maxCandidates = options.maxCandidates ?? MAX_CANDIDATES
    this.activationGraceMs = options.activationGraceMs ?? ACTIVATION_GRACE_MS
    this.activationPollMs = options.activationPollMs ?? ACTIVATION_POLL_MS
    this.logFailure = options.logFailure
    this.hostedPackageIndexUrl = options.hostedPackageIndexUrl
    for (const [label, value] of [
      ['intent TTL', this.intentTtlMs],
      ['candidate TTL', this.candidateTtlMs],
      ['intent limit', this.maxIntents],
      ['candidate limit', this.maxCandidates],
      ['activation grace', this.activationGraceMs],
      ['activation poll interval', this.activationPollMs],
    ] as const) {
      if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`invalid market install ${label}`)
    }
  }

  observeCatalog(snapshot: CatalogSnapshot): void {
    if (this.closed) return
    this.purge()
    for (const item of snapshot.items) {
      const key = candidateKey(snapshot.source.sourceRecordId, item.id)
      this.candidates.delete(key)
      let source: NormalizedGitHubInstallSource | undefined
      if (item.installSource !== undefined) {
        try { source = normalizeGitHubInstallSource(item.repository, item.installSource) }
        catch { continue }
      }
      // Self-hosted tarball: the provider publishes a URL we install verbatim. An npm
      // coordinate is still the default; `registry: 'https'` opts out of the registry.
      const identity = source === undefined && item.package !== undefined && safePackageName(item.package.name)
        ? item.package
        : undefined
      const tarball = identity?.registry === 'https' && identity.tarball !== undefined
        ? {
            url: identity.tarball,
            ...(identity.version === undefined ? {} : { version: identity.version }),
            ...(identity.integrity === undefined ? {} : { integrity: identity.integrity }),
          }
        : undefined
      const packageName = identity !== undefined && (identity.registry === 'npm' || tarball !== undefined)
        ? identity.name
        : undefined
      if (
        item.provenance.sourceRecordId !== snapshot.source.sourceRecordId
        || item.provenance.providerId !== snapshot.source.providerId
        || item.provenance.itemId !== item.id
        || (packageName === undefined && source === undefined)
        || (packageName !== undefined && !marketManagedPackage(packageName))
      ) {
        continue
      }
      const candidate: InstallCandidate = {
        key,
        sourceRecordId: snapshot.source.sourceRecordId,
        providerId: snapshot.source.providerId,
        itemId: item.id,
        displayName: item.displayName,
        ...(packageName === undefined ? {} : { packageName }),
        ...(source === undefined ? {} : { source }),
        ...(tarball === undefined ? {} : { tarball }),
        savedAt: this.now(),
      }
      this.candidates.set(key, candidate)
      this.trim(this.candidates, this.maxCandidates)
    }
  }

  invalidateSource(sourceRecordId: string): void {
    for (const [key, candidate] of this.candidates) {
      if (candidate.sourceRecordId === sourceRecordId) {
        this.candidates.delete(key)
      }
    }
    for (const [token, intent] of this.intents) {
      if (intent.kind === 'install' && intent.candidate.sourceRecordId === sourceRecordId) this.intents.delete(token)
    }
  }

  listInstallablePage(
    source: MarketSourceView,
    snapshot: CatalogSnapshot,
    categories: readonly string[],
    signal: AbortSignal,
    metadata?: MarketCatalogMetadata,
  ): MarketInstallableResponse {
    const operationSignal = this.operationSignal(signal)
    operationSignal.throwIfAborted()
    this.purge()
    this.observeCatalog(snapshot)
    const items = snapshot.items.filter(item => {
      const candidate = this.candidates.get(candidateKey(source.sourceRecordId, item.id))
      return candidate !== undefined
        && candidate.providerId === item.provenance.providerId
    })
    operationSignal.throwIfAborted()
    return {
      source,
      items,
      categories,
      manualInstall: manualInstallHints(items),
      ...(snapshot.page.nextCursor === undefined ? {} : { nextCursor: snapshot.page.nextCursor }),
      ...(metadata === undefined ? {} : { metadata }),
      fetchedAt: new Date(this.now()).toISOString(),
    }
  }

  /** Read the active profile's bundles as the official manager reports them. */
  async listInstallations(signal: AbortSignal): Promise<readonly MarketInstallationView[]> {
    const operationSignal = this.operationSignal(signal)
    const bundles = await this.listBundles()
    operationSignal.throwIfAborted()
    const updates = this.versionedManager() !== undefined
    const localFolders = await this.localDependencyFolders()
    operationSignal.throwIfAborted()
    return bundles.flatMap(bundle => {
      const view = marketInstallationView(bundle, updates)
      if (view === undefined) return []
      // A folder on this machine is behind the package: the Installed view words its actions differently.
      const localSource = localFolders.get(bundle.name)
      return [{ ...view, ...(localSource === undefined ? {} : { localSource }) }]
    })
  }

  /** Folders of the profile's locally installed dependencies, by package name. */
  private async localDependencyFolders(): Promise<Map<string, string>> {
    const profileDir = this.profile().dir
    let manifest: unknown
    try {
      manifest = JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8'))
    } catch {
      return new Map()
    }
    const dependencies = (manifest as { dependencies?: unknown } | null)?.dependencies
    if (typeof dependencies !== 'object' || dependencies === null) return new Map()
    const folders = new Map<string, string>()
    for (const [name, spec] of Object.entries(dependencies as Record<string, unknown>)) {
      const folder = localDependencyFolder(spec, profileDir)
      if (folder !== undefined && safePackageName(name)) folders.set(name, folder)
    }
    return folders
  }

  /**
   * The profile's `node_modules` entry of a package when that entry is a link, as `link:` dependencies are on
   * Windows (junctions).
   */
  private async linkedEntry(packageName: string): Promise<string | undefined> {
    try {
      const path = join(this.profile().dir, 'node_modules', packageName)
      return (await lstat(path)).isSymbolicLink() ? path : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Remove a leftover link itself and nothing it points at. pnpm drops the dependency but keeps the junction of a
   * removed `link:` install in `node_modules`; installing the registry version over that junction empties the
   * folder it points at, which is the developer's source tree. Only `unlink`: a recursive removal would follow it.
   * @returns Whether no link is left.
   */
  private async detachLinkedEntry(packageName: string): Promise<boolean> {
    const path = await this.linkedEntry(packageName)
    if (path === undefined) return true
    try {
      await unlink(path)
    } catch {
      // Something still holds the link: say so instead of installing over it.
      return await this.linkedEntry(packageName) === undefined
    }
    return true
  }

  /** Check one updatable community bundle for newer versions through the official manager's version listing. */
  async checkUpdate(packageName: string, signal: AbortSignal): Promise<MarketInstallationUpdateCheck> {
    const operationSignal = this.operationSignal(signal)
    // TripBuddy: self-hosted packages answer from our own index, never npm.
    const hosted = await this.hostedUpdateCheck(packageName, operationSignal).catch(() => undefined)
    if (hosted !== undefined) return hosted
    const list = await this.listUpdateVersions(packageName, operationSignal)
    return list.status === 'failed' ? list : updateCheck(list)
  }

  /**
   * Resolve an update from the hosted package index. Applies to every installed
   * bundle whose installed version is a plain release, which is what a tarball
   * install pins; the official manager cannot list versions for those.
   */
  private async hostedUpdateCheck(
    packageName: string,
    signal: AbortSignal,
  ): Promise<MarketInstallationUpdateCheck | undefined> {
    const indexUrl = this.hostedPackageIndexUrl
    if (indexUrl === undefined || !safePackageName(packageName)) return undefined
    const bundles = await this.listBundles()
    const installed = bundles.find(item => item.name === packageName)?.version
    if (typeof installed !== 'string' || !stableExactVersion(installed)) return undefined
    let index: { packages?: readonly { name?: unknown; latest?: unknown }[] }
    try {
      const response = await fetch(indexUrl, { signal })
      if (!response.ok) return undefined
      index = await response.json() as typeof index
    } catch {
      return undefined
    }
    const latest = index.packages?.find(entry => entry.name === packageName)?.latest
    if (typeof latest !== 'string' || !stableExactVersion(latest)) return undefined
    return compare(latest, installed) > 0
      ? { status: 'available', installed, version: latest }
      : { status: 'latest', installed }
  }

  async previewInstall(
    sourceRecordId: string,
    itemId: string,
    signal: AbortSignal,
  ): Promise<MarketInstallPreview> {
    const operationSignal = this.operationSignal(signal)
    operationSignal.throwIfAborted()
    this.purge()
    const key = candidateKey(sourceRecordId, itemId)
    const candidate = this.candidates.get(key)
    if (candidate === undefined) {
      throw new MarketInstallError('not-available', 'This catalog item has no verified install target. Refresh the active source and try again.')
    }
    const profile = this.profile()
    if (candidate.packageName !== undefined) await this.assertNotInstalled(candidate.packageName)
    let verification: MarketPackageVerification
    try { verification = await this.verifier.verify(candidate, operationSignal) }
    catch (cause) {
      operationSignal.throwIfAborted()
      throw cause
    }
    operationSignal.throwIfAborted()
    this.assertOpen()
    if (this.candidates.get(key) !== candidate) {
      throw new MarketInstallError('not-available', 'The catalog source changed during verification. Refresh it and try again.')
    }
    const token = this.issueIntent({
      kind: 'install',
      candidate,
      verification,
      profile,
      expiresAt: this.now() + this.intentTtlMs,
    })
    const packageName = verification.packageName ?? candidate.packageName
    if (packageName === undefined || !safePackageName(packageName)) {
      throw new MarketInstallError('verification-failed', 'The verified package name is invalid.')
    }
    await this.assertNotInstalled(packageName)
    return {
      intent: token,
      action: 'install',
      profileName: profile.name,
      packageName,
      version: verification.version,
      displayName: candidate.displayName,
      expiresAt: new Date(this.now() + this.intentTtlMs).toISOString(),
    }
  }

  async executeInstall(token: string, signal: AbortSignal): Promise<MarketInstallResult> {
    return await this.runExclusive(async () => {
      const operationSignal = this.operationSignal(signal)
      const intent = this.consumeIntent(token, 'install')
      this.sameProfile(intent.profile)
      const candidate = intent.candidate
      if (this.candidates.get(candidate.key) !== candidate) {
        throw new MarketInstallError('not-available', 'The verified catalog item is no longer available.')
      }
      const verification = intent.verification
      const packageName = verification.packageName ?? candidate.packageName
      if (packageName === undefined || !safePackageName(packageName)) {
        throw new MarketInstallError('verification-failed', 'The verified package name is invalid.')
      }
      await this.assertNotInstalled(packageName)
      // A link left in `node_modules` — pnpm keeps the junction of a removed `link:` dependency — has to go before
      // the registry version is installed over it, or that install empties the folder it points at.
      if (!(await this.detachLinkedEntry(packageName))) {
        throw new MarketInstallError(
          'conflict',
          'This plugin is still linked from a local folder that could not be unlinked. Restart the app and install it again.',
        )
      }
      if (this.candidates.get(candidate.key) !== candidate) {
        throw new MarketInstallError('not-available', 'The catalog source changed before installation.')
      }
      operationSignal.throwIfAborted()
      // A self-hosted catalog pins the exact tarball; pnpm installs a URL target as-is.
      const target = candidate.tarball !== undefined
        ? candidate.tarball.url
        : candidate.source === undefined
          ? `${packageName}@${verification.version}`
          : githubPackageTarget(candidate.source)
      // The official manager validates the bundle, restores the profile files on
      // failure, selects the bundle, and applies it live where HMR is mounted. A
      // bundle it installed and selected but judged before its rows activated is
      // given the same activation grace as a toggle.
      const result = await this.runChange(
        () => this.manager.installBundle(target, { enabled: true, saveExact: true }),
        'The plugin could not be installed.',
        failed => failed.bundle === undefined ? Promise.resolve(false) : this.awaitActivation(failed.bundle, true, failed, operationSignal),
      )
      const installed = result.bundle ?? packageName
      if (installed !== packageName) {
        throw this.packageManagerError(
          'The package manager installed a different package than the verified target.',
          `expected ${packageName}, installed ${installed}`,
        )
      }
      return { packageName, version: result.version ?? verification.version, application: result.application }
    })
  }

  async executePreview(token: string, signal: AbortSignal): Promise<MarketOperationResult> {
    this.assertOpen()
    this.purge()
    const intent = this.intents.get(token)
    if (intent === undefined) {
      throw new MarketInstallError('intent-expired', 'The confirmation expired or was already used. Preview the operation again.')
    }
    switch (intent.kind) {
      case 'install': return { action: 'install', ...await this.executeInstall(token, signal) }
      case 'uninstall': return { action: 'uninstall', ...await this.executeUninstall(token, signal) }
      case 'update': return { action: 'update', ...await this.executeUpdate(token, signal) }
    }
  }

  async previewUninstallPackage(packageName: string, signal: AbortSignal): Promise<MarketUninstallPreview> {
    const operationSignal = this.operationSignal(signal)
    operationSignal.throwIfAborted()
    const profile = this.profile()
    const bundle = await this.removableBundle(packageName)
    operationSignal.throwIfAborted()
    const localSource = (await this.localDependencyFolders()).get(packageName)
    operationSignal.throwIfAborted()
    const expiresAt = this.now() + this.intentTtlMs
    const token = this.issueIntent({
      kind: 'uninstall',
      packageName,
      displayName: packageName,
      profile,
      expiresAt,
    })
    return {
      intent: token,
      action: 'uninstall',
      profileName: profile.name,
      packageName,
      ...(bundle.version === undefined ? {} : { version: bundle.version }),
      ...(localSource === undefined ? {} : { localSource }),
      displayName: packageName,
      expiresAt: new Date(expiresAt).toISOString(),
    }
  }

  async executeUninstall(token: string, signal: AbortSignal): Promise<MarketUninstallResult> {
    return await this.runExclusive(async () => {
      const operationSignal = this.operationSignal(signal)
      const intent = this.consumeIntent(token, 'uninstall')
      this.sameProfile(intent.profile)
      await this.removableBundle(intent.packageName)
      operationSignal.throwIfAborted()
      // The official manager deselects and unloads the bundle before pnpm removes it.
      const result = await this.runChange(
        () => this.manager.removeBundle(intent.packageName),
        'The plugin could not be removed.',
      )
      // pnpm removed the dependency but keeps its junction; take the link out so nothing installs over it later.
      await this.detachLinkedEntry(intent.packageName)
      return { packageName: intent.packageName, application: result.application }
    })
  }

  /**
   * Confirm an update to the version the official Plugins page would offer: the manager lists the bundle's newer
   * versions again, and the newest installable one becomes the one-shot target.
   */
  async previewUpdatePackage(packageName: string, signal: AbortSignal): Promise<MarketUpdatePreview> {
    const operationSignal = this.operationSignal(signal)
    const profile = this.profile()
    const list = await this.listUpdateVersions(packageName, operationSignal)
    if (list.status === 'failed') {
      throw new MarketInstallError('verification-failed', 'The newer versions of this plugin could not be read from its registry.', list.reason)
    }
    const target = updateCandidate(list)
    if (target === undefined) throw new MarketInstallError('not-available', 'No newer version of this plugin can be installed.')
    const expiresAt = this.now() + this.intentTtlMs
    const token = this.issueIntent({
      kind: 'update',
      packageName,
      from: list.installed,
      to: target.version,
      registry: list.registry,
      profile,
      expiresAt,
    })
    return {
      intent: token,
      action: 'update',
      profileName: profile.name,
      packageName,
      fromVersion: list.installed,
      version: target.version,
      registry: list.registry,
      displayName: packageName,
      expiresAt: new Date(expiresAt).toISOString(),
    }
  }

  async executeUpdate(token: string, signal: AbortSignal): Promise<MarketUpdateResult> {
    return await this.runExclusive(async () => {
      const operationSignal = this.operationSignal(signal)
      const intent = this.consumeIntent(token, 'update')
      this.sameProfile(intent.profile)
      const { manager, bundle } = await this.updatableBundle(intent.packageName)
      if (bundle.version !== intent.from) {
        throw new MarketInstallError('conflict', 'The installed version changed after preview. Check for updates again.')
      }
      operationSignal.throwIfAborted()
      // Never replace a folder-linked install in one operation: see `detachLinkedEntry`.
      if (!(await this.detachLinkedEntry(intent.packageName))) {
        throw new MarketInstallError(
          'conflict',
          'This plugin is still linked from a local folder that could not be unlinked. Restart the app and update it again.',
        )
      }
      // The manager checks the target on the registry. With HMR it removes the installed version and installs the
      // target with the same selection, installing the removed version again when the target fails; without HMR it
      // installs over the running version for the next start.
      let update: PluginUpdateResult
      try {
        update = await manager.updateBundle(intent.packageName, intent.to, { registry: intent.registry })
      } catch (cause) {
        throw this.packageManagerError(
          'The plugin manager could not run the package operation.',
          cause instanceof Error ? cause.stack ?? cause.message : String(cause),
        )
      }
      return this.updateResult(intent, update)
    })
  }

  /** Select or deselect one profile bundle's layer through the official manager, keeping its dependency installed. */
  async setEnabled(packageName: string, enabled: boolean, signal: AbortSignal): Promise<MarketToggleResult> {
    return await this.runExclusive(async () => {
      const operationSignal = this.operationSignal(signal)
      if (!safePackageName(packageName) || !marketManagedPackage(packageName)) {
        throw new MarketInstallError('invalid-request', 'The Profile plugin package name is invalid.')
      }
      const view = (await this.listInstallations(operationSignal)).find(item => item.packageName === packageName)
      if (view === undefined || !view.toggleable) {
        throw new MarketInstallError('not-available', 'This plugin can no longer be enabled or disabled here. Refresh and try again.')
      }
      operationSignal.throwIfAborted()
      const result = await this.runChange(
        () => this.manager.setBundleEnabled(packageName, enabled),
        enabled ? 'The plugin could not be enabled.' : 'The plugin could not be disabled.',
        failed => this.awaitActivation(packageName, enabled, failed, operationSignal),
      )
      return { packageName, enabled, application: result.application }
    })
  }

  dispose(): void {
    if (this.closed) return
    this.closed = true
    this.generation.abort(new DOMException('Market install service was disposed', 'AbortError'))
    this.candidates.clear()
    this.intents.clear()
  }

  private profile(): MarketDesktopProfile {
    const profile = this.currentProfile()
    if (!profile.name || !isAbsolute(profile.dir) || profile.dir.includes('\0')) {
      throw new MarketInstallError('operation-failed', 'The active profile is unavailable.')
    }
    return Object.freeze({ name: profile.name, dir: resolve(profile.dir) })
  }

  private sameProfile(expected: MarketDesktopProfile): MarketDesktopProfile {
    const current = this.profile()
    if (current.name !== expected.name || current.dir !== expected.dir) {
      throw new MarketInstallError('conflict', 'The active profile changed after preview.')
    }
    return current
  }

  private async listBundles(): Promise<readonly BundleInfo[]> {
    try {
      return await this.manager.listBundles()
    } catch (cause) {
      throw this.packageManagerError(
        'The plugin manager could not read the active profile.',
        cause instanceof Error ? cause.message : String(cause),
      )
    }
  }

  private async assertNotInstalled(packageName: string): Promise<void> {
    const bundles = await this.listBundles()
    if (bundles.some(bundle => bundle.name === packageName && bundleKnown(bundle))) {
      throw new MarketInstallError('conflict', 'This plugin is already managed by the active profile.')
    }
  }

  private async removableBundle(packageName: string): Promise<BundleInfo> {
    if (!safePackageName(packageName) || !marketManagedPackage(packageName)) {
      throw new MarketInstallError('invalid-request', 'The Profile plugin package name is invalid.')
    }
    const bundle = (await this.listBundles()).find(item => item.name === packageName)
    if (bundle === undefined || marketInstallationView(bundle)?.removable !== true) {
      throw new MarketInstallError('conflict', 'This plugin is no longer a removable dependency of the active Profile.')
    }
    return bundle
  }

  /** The manager, when it lists and installs newer versions. */
  private versionedManager(): VersionedMarketPluginManager | undefined {
    const manager = this.manager
    return typeof manager.listVersions === 'function' && typeof manager.updateBundle === 'function'
      ? manager as VersionedMarketPluginManager
      : undefined
  }

  /** The bundle and the manager that updates it, while the Installed view still offers its update. */
  private async updatableBundle(packageName: string): Promise<{ readonly manager: VersionedMarketPluginManager; readonly bundle: BundleInfo }> {
    if (!safePackageName(packageName) || !marketManagedPackage(packageName)) {
      throw new MarketInstallError('invalid-request', 'The Profile plugin package name is invalid.')
    }
    const manager = this.versionedManager()
    if (manager === undefined) {
      throw new MarketInstallError('not-available', 'The plugin manager of this DSH release does not update plugins.')
    }
    const bundle = (await this.listBundles()).find(item => item.name === packageName)
    if (bundle === undefined || marketInstallationView(bundle, true)?.updatable !== true) {
      throw new MarketInstallError('conflict', 'This plugin can no longer be updated here. Refresh and try again.')
    }
    return { manager, bundle }
  }

  /** List an updatable bundle's newer versions, or why no registry listed them. */
  private async listUpdateVersions(packageName: string, signal: AbortSignal): Promise<ListedVersions | UnlistedVersions> {
    const { manager } = await this.updatableBundle(packageName)
    signal.throwIfAborted()
    let list: PluginVersionList
    try {
      // An empty options object asks the registries the manager plans for the package.
      list = await manager.listVersions(packageName, {}, signal)
    } catch (cause) {
      signal.throwIfAborted()
      throw this.packageManagerError(
        'The plugin manager could not list the plugin versions.',
        cause instanceof Error ? cause.stack ?? cause.message : String(cause),
      )
    }
    signal.throwIfAborted()
    if (list.status === 'listed') return list
    switch (list.problem) {
      case 'not-updatable':
        throw new MarketInstallError('conflict', 'This plugin can no longer be updated here. Refresh and try again.')
      case 'network':
      case 'not-found':
      case 'unknown':
        return { status: 'failed', problem: list.problem, reason: list.reason }
    }
  }

  /** Read how an official update ended; an update that left the target uninstalled goes to the Desktop log. */
  private updateResult(intent: UpdateIntent, update: PluginUpdateResult): MarketUpdateResult {
    const base = { packageName: intent.packageName, fromVersion: intent.from, version: intent.to }
    const result = update.result
    if (update.step === 'install') {
      switch (result.application) {
        case 'applied':
        case 'restart-required':
        case 'overridden':
          return { ...base, version: result.version ?? intent.to, outcome: 'updated', application: result.application }
        case 'failed':
        case 'cancelled':
          break
      }
    }
    // Without a reinstallation nothing was removed: the target was refused, or installed over the running version and rolled back.
    const outcome: MarketUpdateOutcome = update.step === 'check'
      ? 'refused'
      : update.step === 'remove'
        ? 'remove-failed'
        : update.restore === undefined
          ? 'kept'
          : failedChange(update.restore) ? 'broken' : 'restored'
    const details = [
      managementMessage(result.error) ?? '',
      changeDetails(result, ...(update.restore !== undefined && failedChange(update.restore) ? [update.restore] : [])),
    ].filter(section => section.length > 0).join('\n\n')
    this.logPackageFailure(`The update of ${intent.packageName} from ${intent.from} to ${intent.to} ended as ${outcome}.`, details)
    return { ...base, outcome, ...(details === '' ? {} : { details }) }
  }

  /**
   * Run one official change and settle it: an applied, restart-pending or
   * overridden change returns; a failed or cancelled one becomes a Market
   * error carrying the manager's bounded pnpm output for the failure dialog
   * and the Desktop log. `recover` may turn a failed change whose files were
   * saved into an applied one once the Host state settles.
   */
  private async runChange(
    operation: () => Promise<ChangeResult>,
    fallback: string,
    recover?: (failed: ChangeResult) => Promise<boolean>,
  ): Promise<ChangeResult & { readonly application: MarketOperationApplication }> {
    let result: ChangeResult
    try {
      result = await operation()
    } catch (cause) {
      throw this.packageManagerError(
        'The plugin manager could not run the package operation.',
        cause instanceof Error ? cause.stack ?? cause.message : String(cause),
      )
    }
    switch (result.application) {
      case 'applied':
      case 'restart-required':
      case 'overridden':
        return { ...result, application: result.application }
      case 'cancelled':
        throw this.packageManagerError('The package operation was cancelled.', result.packageResult?.output ?? '')
      case 'failed': {
        if (result.changed && recover !== undefined && await recover(result)) return { ...result, application: 'applied' }
        throw this.packageManagerError(managementMessage(result.error) ?? fallback, changeDetails(result))
      }
    }
  }

  /**
   * Whether a saved selection the manager reported as failed has in fact
   * settled. The manager judges activation the moment its reload returns, so a
   * row still waiting for a service it injects counts as a failure there even
   * when it activates right after; the Market re-reads the rows' live phases
   * for a bounded grace period and accepts the change once every row of an
   * enabled bundle is active, or no row of a disabled bundle is live. A row
   * that fails, a selection that does not match, or a bundle the manager
   * cannot read keeps the original failure.
   * @returns true once the requested selection is live.
   */
  private async awaitActivation(name: string, enabled: boolean, failed: ChangeResult, signal: AbortSignal): Promise<boolean> {
    const deadline = this.now() + this.activationGraceMs
    while (!signal.aborted) {
      const bundle = (await this.manager.listBundles()).find(item => item.name === name)
      if (bundle === undefined || bundle.enabled !== enabled || bundle.error !== undefined) return false
      if (!enabled) {
        if (bundle.rows.every(row => row.entryId === undefined)) return true
      } else if (bundle.rows.length > 0 && bundle.rows.every(row => row.entryId !== undefined)) {
        const plugins = await this.manager.listPlugins()
        const phases = bundle.rows.map(row => plugins.find(plugin => plugin.entryId === row.entryId)?.fiberPhase)
        if (phases.some(phase => phase === 'failed' || phase === undefined)) return false
        if (phases.every(phase => phase === 'active')) return true
      }
      if (this.now() >= deadline) return false
      await new Promise<void>(resolve => {
        const finish = (): void => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve() }
        const timer = setTimeout(finish, this.activationPollMs)
        signal.addEventListener('abort', finish, { once: true })
      })
    }
    this.logFailure?.(`dsh-community-market: activation wait for ${name} ended before the Host settled: ${failed.error?.diagnostic ?? ''}`)
    return false
  }

  private issueIntent(intent: MarketIntent): string {
    this.assertOpen()
    this.purge()
    let token = opaqueToken()
    while (this.intents.has(token)) token = opaqueToken()
    this.intents.set(token, intent)
    this.trim(this.intents, this.maxIntents)
    return token
  }

  private consumeIntent<K extends MarketIntent['kind']>(token: string, kind: K): Extract<MarketIntent, { kind: K }> {
    this.purge()
    const intent = this.intents.get(token)
    if (intent === undefined || intent.kind !== kind) {
      throw new MarketInstallError('intent-expired', 'The confirmation expired or was already used. Preview the operation again.')
    }
    this.intents.delete(token)
    return intent as Extract<MarketIntent, { kind: K }>
  }

  private purge(): void {
    const now = this.now()
    for (const [key, candidate] of this.candidates) {
      if (now - candidate.savedAt >= this.candidateTtlMs) {
        this.candidates.delete(key)
      }
    }
    for (const [token, intent] of this.intents) {
      if (now >= intent.expiresAt) this.intents.delete(token)
    }
  }

  private trim<T>(map: Map<string, T>, limit: number): void {
    while (map.size > limit) {
      const oldest = map.keys().next().value as string | undefined
      if (oldest === undefined) return
      map.delete(oldest)
    }
  }

  private async runExclusive<T>(task: () => Promise<T>): Promise<T> {
    this.assertOpen()
    if (this.operationActive) throw new MarketInstallError('conflict', 'Another market package operation is already running.')
    this.operationActive = true
    try {
      return await task()
    } finally {
      this.operationActive = false
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new MarketInstallError('operation-failed', 'The market install service is unavailable.')
  }

  private operationSignal(signal: AbortSignal): AbortSignal {
    signal.throwIfAborted()
    this.assertOpen()
    return AbortSignal.any([signal, this.generation.signal])
  }

  private packageManagerError(message: string, details: string): MarketInstallError {
    this.logPackageFailure(message, details)
    return new MarketInstallError('operation-failed', message, ...(details === '' ? [] : [details]))
  }

  private logPackageFailure(message: string, details: string): void {
    try { this.logFailure?.(`dsh-community-market: ${message}${details === '' ? '' : `\n${details}`}`) } catch {}
  }
}
