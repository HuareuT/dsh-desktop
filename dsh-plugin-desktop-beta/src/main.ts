/** Official Desktop transport with a Host-independent native shell. */
import { installDesktopShortcuts } from './keyboard.ts'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { access, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { freemem, totalmem } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { app, BrowserWindow, clipboard, crashReporter, dialog, ipcMain, Menu, nativeTheme, net, Notification, protocol, safeStorage, screen, session, shell, type IpcMainInvokeEvent, type MenuItemConstructorOptions, type OpenDialogOptions } from 'electron'
import { appRequestHeaders, forwardWebRequest, serveWebDocument } from './web-document.ts'
import { installAppDownloads } from './app-downloads.ts'
import { installDesktopFileDrag, installFileActions, liveshareOwnerLogin } from './upstream-family.ts'
import { claimDesktopSingleInstance } from './single-instance.ts'
import { NEXT_PACKAGE, NextProfiles, parseFeatures, profileName } from './profiles.ts'
import { APP_URL, IPC, SHELL_URL } from './ipc.ts'
import { WINDOWS_TITLEBAR_HEIGHT } from './windows-layout.ts'
import { preferredDesktopLocale, resolveDesktopLocale } from './menu-locale.ts'
import { NativeLocaleStore } from './native-locale.ts'
import { NextDesktopRuntime } from './desktop-runtime.ts'
import { probeSystemProxy, type DesktopSystemProxyProbe } from './system-proxy.ts'
import { readSystemProxyConfiguration } from './system-proxy-configuration.ts'
import { resolveDesktopShellEnvironment, type DesktopShellEnvironmentResolution } from './shell-environment.ts'
import { ensureUtf8Locale } from './shell-locale.ts'
import { DEFAULT_PROFILE, NATIVE_ACCESS_HEADER, type DesktopCommand, type DesktopState, type DesktopSettingsPage } from './desktop-contract.ts'
import { portsChanged, parsePreferences } from './desktop-preferences.ts'
import { NativeDesktop, applyWindowMaterial } from './native-desktop.ts'
import { desktopLanAddresses } from './lan-addresses.ts'
import { createLanHttpsCertificate, lanHttpsCertificateDiagnostic } from './lan-https-certificate.ts'
import { desktopTerminalStateDirectory, openDesktopTerminal } from './desktop-terminal.ts'
import { dshCommandArguments, dshCommandInvocation } from './dsh-command.ts'
import { createPackageRunner } from './extensions.ts'
import { bundledPnpmEntry, bundledPnpmInvocation } from './bundled-pnpm.ts'
import { applyDesktopPackageManagerPolicy } from './pnpm-policy.ts'
import { auxiliaryWindowChromeOptions, auxiliaryWindowHasCustomFrame } from '../../dsh-plugin-desktop/src/auxiliary-window-options.ts'
import { cleanupDisposableTree } from '../../dsh-plugin-desktop/src/disposable-tree.ts'
import { installEditingContextMenu } from '../../dsh-plugin-desktop/src/context-menu.ts'
import { atomicJson, privateDirectory } from './private-files.ts'
import { windowMaterial } from './window-material.ts'
import { captureMainWindowState, FileMainWindowStateStore, fitMainWindowBounds, sameMainWindowState, type MainWindowState } from './main-window-state.ts'
import { DE_ELEVATED_ARGUMENT, ONBOARDING_ARGUMENT, RECOVERY_ARGUMENT, SAFE_ARGUMENT, relaunchApp, relaunchArguments } from './relaunch.ts'
import { DESKTOP_RUNTIME_FILE, readInstalledPackageVersion, verifyPackagedRuntimeIdentity } from './runtime-tree.ts'
import { unpackedPath } from './asar-archive-policy.ts'
import { createNativePermissions, installMediaPermissions } from './electron-permissions.ts'
import { DATA_DIRECTORY_VARIABLE, dataDirectoryChange, dataDirectoryLocationFile, dataDirectoryLocationRoot, migrateLegacyDefaultHome, readDataDirectory, rememberDataDirectory, sameDirectory, validateDataDirectory } from './data-directory.ts'
import { assertBackupLocation, backupDirectoryName, copyDataDirectory } from './data-backup.ts'
import { maskSecrets } from './mask-secrets.ts'
import { DesktopBrowserGuests } from './browser-guests.ts'
import { PlatformLoginWindow } from './platform-login-window.ts'
import { DesktopPlatformView, platformBounds } from './platform-view.ts'
import { PLATFORM_IPC } from './platform-ipc.ts'
import { NextUpdates } from './updates.ts'
import { createArtifactRequest } from './update-transport.ts'
import { NextUpdateInstaller } from './update-installer.ts'
import { macUpdateArch } from './update-arch.ts'
import { manualUpdateHint, releaseNotesUrl, updateAction, updateCheckSummary, updateLabel } from './update-state.ts'
import { presentUpdate } from './update-presentation.ts'
import { showNotice, type NoticeOptions } from './notice-dialog.ts'
import { composeOverlay, readOverlay, writeOverlay } from './profile-overlay.ts'
import { ACCOUNT_DATA_IDS, accountDataOverlay, accountDirectoryName, claimLegacyAccountData } from './account-data.ts'
import { DESKTOP_SHUTDOWN_TIMEOUT_MS } from '../../dsh-plugin-desktop/src/shutdown.ts'
import { isDesktopRendererStatus, NextRendererRecovery, type DesktopNavigationCause } from './renderer-recovery.ts'
import { deElevateAtStartup, lowIntegrityAtStartup, windowsElevation } from './windows-elevation.ts'
import { createSandboxLaunchReporter, gpuLaunchFailure, lowIntegrityLaunchDialog, rendererLaunchFailure } from './sandbox-launch.ts'
import { pickOutsideProgramDirectory, programDirectory, programDirectoryRefusal, refusedProgramDirectoryOverlap, type ProgramDirectoryOverlap, type ProgramDirectoryPurpose } from './program-directory.ts'
import { startCrashReporting } from './crash-reporting.ts'

// Below Medium integrity Chromium cannot start its GPU process and ends the launch without a word (#1564).
const lowIntegrity = lowIntegrityAtStartup({ platform: process.platform, argv: process.argv, executable: process.execPath })
if (lowIntegrity) {
  const text = lowIntegrityLaunchDialog(lowIntegrity, preferredDesktopLocale(app.getPreferredSystemLanguages()))
  dialog.showErrorBox(text.title, `${text.message}\n\n${text.detail}`)
  app.exit(1)
}
// An elevated Windows launch restarts with the user's normal token before Chromium starts any child (#1487).
const startupElevation = deElevateAtStartup({ platform: process.platform, packaged: app.isPackaged, argv: process.argv, executable: process.execPath })
if (startupElevation.relaunched) app.exit(0)
const startupElevationState = startupElevation.relaunched ? {} : startupElevation.state

// Inherit the package policy across the Host and every runtime child process.
applyDesktopPackageManagerPolicy(process.env)

const root = dirname(NEXT_PACKAGE)
// Workspace and data directory choices stay out of the installation (#1564).
const program = programDirectory(process.platform, process.execPath)
// Read once: an in-app relaunch inherits this process's environment, not later user variables.
const environmentHome = process.env[DATA_DIRECTORY_VARIABLE] || undefined
// The in-app choice keeps its former Next-owned anchor, whatever the variable says.
const locationRoot = dataDirectoryLocationRoot(app.isPackaged, () => app.getPath('appData'), root)
const locationFile = dataDirectoryLocationFile(locationRoot)
// Bring a former default `~/.dsh-beta` onto the renamed default once, before it is read.
if (environmentHome === undefined) migrateLegacyDefaultHome(locationRoot)
const dataLocation = readDataDirectory(locationRoot, environmentHome)
const home = dataLocation.home
let dataSource = dataLocation.source
// Linux has no tray terminal; `<app> dsh …` is its `dsh` command and never opens the desktop (#1568).
const dshArguments = dshCommandArguments(process.argv, process.platform, process.defaultApp === true)
if (dshArguments !== undefined) execDshCommand(dshArguments)
const normalElectronData = join(home, 'electron-user-data')
privateDirectory(normalElectronData)
app.setName('TripBuddy')
// Keep one application owner across normal and safe launches, before switching
// Chromium storage to the disposable environment.
app.setPath('userData', normalElectronData)
// app.exit() before the message loop exits at once; never let the replaced launch own the instance regardless.
const ownsInstance = !startupElevation.relaunched && claimDesktopSingleInstance(app, openMain)
const safeModeRequested = process.argv.includes(SAFE_ARGUMENT)
const safeElectronData = join(normalElectronData, 'safe-mode')
if (ownsInstance) {
  if (safeModeRequested) {
    cleanupDisposableTree(safeElectronData)
    privateDirectory(safeElectronData)
  } else {
    try { cleanupDisposableTree(safeElectronData) }
    catch (error) { console.error('Next Safe Mode state cleanup failed', error) }
  }
}
const electronData = ownsInstance && safeModeRequested ? safeElectronData : normalElectronData
const nativeLocale = new NativeLocaleStore(safeModeRequested ? electronData : home)
const mainWindowState = new FileMainWindowStateStore(safeModeRequested ? electronData : home)
app.setPath('userData', electronData)
app.setPath('sessionData', electronData)
protocol.registerSchemesAsPrivileged([{ scheme: 'dsh-app', privileges: {
  // As upstream Desktop registers it: `codeCache` lets V8 reuse compiled application scripts across launches.
  standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true,
} }])

let mainWindow: BrowserWindow | undefined
let rendererRecovery: NextRendererRecovery | undefined
let rendererDocumentId = ''
/** The main-window load the Desktop started, until its navigation begins or the load settles; any other main-frame navigation came from the page. */
let pendingNavigation: { readonly owner: BrowserWindow; readonly cause: Exclude<DesktopNavigationCause, 'page'> } | undefined
/** The main window's interface has mounted at least once, so a later renderer failure stops a running Desktop. */
let rendererHealthy = false
// Storage partitions outlive individual windows, so the guest owner is process-scoped.
let desktopShortcuts: ReturnType<typeof installDesktopShortcuts> | undefined
/** Removes the native file drag's temporary exports, where the followed DSH release drags files natively. */
let disposeFileDrag: (() => Promise<void>) | undefined
const browserGuests = new DesktopBrowserGuests(() => runtime.auth ? [new URL(runtime.auth.url).origin] : [])
let shellWindow: BrowserWindow | undefined
let recoveryRunner: ReturnType<typeof createPackageRunner> | undefined
let replacingWindow = false
let diagnosticsFile: string | undefined
let recoveryNotice: NonNullable<DesktopState['recovery']>['notice']
let recoveryStopping: Promise<void> | undefined
let recoveryRequest: Promise<boolean | void> | undefined
let pendingSettings: DesktopSettingsPage | undefined
let quitting = false
let onboarding = false
let onboardingSurfaceActive = false
let onboardingComputerUse = false
// TripBuddy T8 PoC: cloud-verified login gate in front of the whole startup chain.
let tripbuddyLoggedIn = false
let tripbuddyLoginBusy = false
let tripbuddyToken: string | undefined
/** Set once runtime.start() has been issued, so a post-logout re-login reuses the live host. */
let tripbuddyHostStarted = false
/** T13.7: cloud-driven env grants, replacing the hardcoded per-plugin mappings.
 * The login/verify responses carry env_grants: every registry env_key mapped to '1'/'0'
 * for this user (backend envGrantsFor, fail-closed on api_enabled=0). We mirror the map
 * into process.env before host composition so the profile patch gate lines
 * (`disabled: !!js "process.env.TRIPBUDDY_ENABLE_X !== '1'"`) stay backend-driven — adding
 * a gated surface is a registry edit, not a desktop release.
 * Fail-closed: an old/missing backend leaves the map empty → all gates shut.
 * The host child inherits this shell's environment (createHost spreads process.env). */
let tripbuddyEnvGrants: Record<string, string> = {}
/** Directory under `<home>/accounts` that holds the signed-in account's conversations. */
let tripbuddyAccountDirectory: string | undefined
const tripbuddyAppliedEnvKeys = new Set<string>()
function tripbuddyApplyRoleEnv(): void {
  for (const key of tripbuddyAppliedEnvKeys) delete process.env[key]
  tripbuddyAppliedEnvKeys.clear()
  for (const [key, value] of Object.entries(tripbuddyEnvGrants)) {
    process.env[key] = value
    tripbuddyAppliedEnvKeys.add(key)
  }
}
/** Asks the backend for per-plugin runtime secrets and hands them to the host process
 *  through the environment. The plugin deletes that variable while composing, so the
 *  Agent (which inherits the host environment) never sees them; business APIs then
 *  require a signature only the plugin can produce. */
async function tripbuddyApplyPluginSecrets(token: string): Promise<void> {
  try {
    const active = tripbuddyActiveProfileName()
    const manifest = JSON.parse(readFileSync(join(home, 'profiles', active, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
    }
    const installed = Object.keys(manifest.dependencies ?? {}).filter((name) => name.startsWith('tb-plugin-'))
    if (installed.length === 0) return
    const { status, body } = await tripbuddyRequest(
      `/api/plugin-secrets?installed=${encodeURIComponent(installed.join(','))}`,
      { method: 'GET', headers: { authorization: `Bearer ${token}` } }
    )
    const secrets = body?.secrets
    if (status !== 200 || body?.ok !== true || secrets === null || typeof secrets !== 'object') {
      runtime.diagnostics.append('Travel secrets: unavailable (' + String(status) + ')', 'warn')
      return
    }
    process.env.TRIPBUDDY_PLUGIN_SECRETS = JSON.stringify(secrets)
    runtime.diagnostics.append('Travel secrets: issued for ' + Object.keys(secrets as object).length + ' plugin(s)', 'info')
  } catch (error) {
    runtime.diagnostics.append('Travel secrets: failed (' + String(error) + ')', 'warn')
  }
}
function tripbuddyActiveProfileName(): string {
  try {
    const state = JSON.parse(readFileSync(join(home, 'desktop-next.json'), 'utf8')) as { active?: unknown }
    if (typeof state.active === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(state.active)) return state.active
  } catch { /* fall through */ }
  return 'tb-profile'
}
/** Our gateway, not the vendor API: every model call spends the account's relay quota.
 *  The endpoint is a constant (the profile patch points the provider here), the key is
 *  per account and comes from the control plane. */
const TRIPBUDDY_RELAY_BASE_URL = 'https://relay.tipsmuseum.com/v1'
const TRIPBUDDY_RELAY_KEY_VAR = 'TRIPBUDDY_RELAY_KEY'
/** Park the account's relay key in the environment the Host inherits. The credentials
 *  seam resolves `TRIPBUDDY_RELAY_KEY` from the inherited environment, so the provider
 *  authenticates without ever storing the key on this machine. */
async function tripbuddyApplyRelayKey(token: string): Promise<void> {
  if (token.length === 0) return
  try {
    const { status, body } = await tripbuddyRequest('/api/me/relay-key', { method: 'GET', headers: { authorization: `Bearer ${token}` } })
    const key = body?.key
    if (status !== 200 || typeof key !== 'string' || key.length === 0) {
      runtime.diagnostics.append('Travel relay: model key unavailable (' + String(status) + ')', 'warn')
      return
    }
    process.env[TRIPBUDDY_RELAY_KEY_VAR] = key
    runtime.diagnostics.append('Travel relay: model key ready', 'info')
  } catch (error) {
    runtime.diagnostics.append('Travel relay: failed (' + String(error) + ')', 'warn')
  }
}
function tripbuddyForgetRelayKey(): void {
  delete process.env[TRIPBUDDY_RELAY_KEY_VAR]
}
/** One entry of the provider catalog written into the profile patch. */
interface TripBuddyRelayModel {
  id: string
  name: string
  contextWindow: number
  inputModalities: readonly string[]
}
/** The window we assume for a model the gateway does not describe. It has to stay well
 *  above the compactor's fixed completion reservation, and 1M is what our upstream serves. */
const TRIPBUDDY_MODEL_CONTEXT = 1_048_576
/** Vendor prefixes that need their own casing when a name is derived from an id. */
const TRIPBUDDY_MODEL_WORDS: Readonly<Record<string, string>> = { deepseek: 'DeepSeek' }
/** The picker shows the model's own name, not ours: `deepseek-chat` → `DeepSeek Chat`.
 *  The relay decides which ids exist, so deriving the label keeps the two in step. */
function tripbuddyModelName(id: string): string {
  // `deepseek-ai/DeepSeek-V3.1` → `DeepSeek V3.1`
  const tail = id.includes('/') ? id.slice(id.lastIndexOf('/') + 1) : id
  const words = tail.split(/[-_]+/).filter(part => part.length > 0)
  return words.map(word => {
    const known = TRIPBUDDY_MODEL_WORDS[word.toLowerCase()]
    if (known !== undefined) return known
    return /^[a-z]/.test(word) ? word.charAt(0).toUpperCase() + word.slice(1) : word
  }).join(' ')
}
function tripbuddyModelModalities(id: string): readonly string[] {
  return /(vl|vision|image)/i.test(id) ? ['text', 'image'] : ['text']
}
/** Ask the gateway what it serves. The catalog is ours to declare — the adapter only
 *  follows an upstream `/models` listing for the vendor origin — so a model added in the
 *  relay shows up here as soon as we rebuild the route with the new list. */
async function tripbuddyRelayModels(): Promise<TripBuddyRelayModel[] | undefined> {
  const key = process.env[TRIPBUDDY_RELAY_KEY_VAR]
  if (key === undefined || key.length === 0) return undefined
  try {
    const response = await fetch(`${TRIPBUDDY_RELAY_BASE_URL}/models`, {
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(8_000),
    })
    if (!response.ok) {
      runtime.diagnostics.append(`TripBuddy models: catalog unavailable (${String(response.status)})`, 'warn')
      return undefined
    }
    const payload = await response.json() as { data?: { id?: unknown }[] }
    const ids = (payload.data ?? [])
      .map(entry => entry.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0)
    runtime.diagnostics.append(`TripBuddy models: catalog from relay (${String(ids.length)} models)`, 'info')
    return ids.map(id => ({
      id,
      name: tripbuddyModelName(id),
      contextWindow: TRIPBUDDY_MODEL_CONTEXT,
      inputModalities: tripbuddyModelModalities(id),
    }))
  } catch (error) {
    runtime.diagnostics.append(`TripBuddy models: catalog failed (${error instanceof Error ? error.message : String(error)})`, 'warn')
    return undefined
  }
}
function tripbuddyReadEnvGrants(body: Record<string, unknown> | null): void {
  const grants = body?.env_grants
  const out: Record<string, string> = {}
  if (grants !== null && typeof grants === 'object' && !Array.isArray(grants)) {
    for (const [key, value] of Object.entries(grants as Record<string, unknown>)) {
      if (typeof key === 'string' && /^TRIPBUDDY_ENABLE_[A-Z0-9_]{1,40}$/.test(key) && (value === '1' || value === '0')) out[key] = value
    }
  }
  // The account's role rides along in the same map: the gate of a plugin that exists only
  // on this machine lets administrators through (tripbuddyEnsureReleaseGates), and the
  // role must leave with the grants when the account signs out.
  const role = (body?.user as { role?: unknown } | null | undefined)?.role
  if (typeof role === 'string' && /^[a-z_]{1,32}$/.test(role)) out.TRIPBUDDY_USER_ROLE = role
  // The account's directory rides along too: the Host keeps conversations under it
  // (tripbuddyEnsureAccountDataRoots), so they never show up under another account.
  tripbuddyAccountDirectory = undefined
  const username = (body?.user as { username?: unknown } | null | undefined)?.username
  if (typeof username === 'string' && username !== '') {
    tripbuddyAccountDirectory = accountDirectoryName(username)
    out.TRIPBUDDY_USER = tripbuddyAccountDirectory
  }
  tripbuddyEnvGrants = out
}
const TRIPBUDDY_AUTH_BASE = 'https://work.tipsmuseum.com'
const TRIPBUDDY_SESSION_FILE = join(home, '.tripbuddy-session.json')
/** Authorization payload of the last successful verify/login, mirrored to disk so a
 *  cold start that cannot reach the backend still composes the entitled plugins. */
const TRIPBUDDY_GRANTS_FILE = join(home, '.tripbuddy-grants.json')
let tripbuddySessionSnapshot: Record<string, unknown> | undefined
/** Keep-alive cadence: well inside the 12h sliding window, cheap enough to ignore. */
const TRIPBUDDY_KEEPALIVE_MS = 30 * 60 * 1000
type TripSession = { token: string; refreshToken?: string; user: string }
const TRIPBUDDY_SESSION_FORMAT = 2
async function tripbuddyRequest(path: string, init: RequestInit): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const response = await fetch(`${TRIPBUDDY_AUTH_BASE}${path}`, { ...init, signal: AbortSignal.timeout(10_000) })
  let body: Record<string, unknown> | null = null
  try { body = await response.json() as Record<string, unknown> } catch { /* non-JSON error body */ }
  return { status: response.status, body }
}
function tripbuddySessionFrom(record: Record<string, unknown>): TripSession | undefined {
  if (typeof record.token !== 'string' || record.token === '') return undefined
  return {
    token: record.token,
    refreshToken: typeof record.refreshToken === 'string' && record.refreshToken !== '' ? record.refreshToken : undefined,
    user: typeof record.user === 'string' ? record.user : '',
  }
}
/**
 * The access token is what every plugin request carries, so it is sealed with the OS
 * keychain when possible: a backup of the home directory alone must not yield a working
 * bearer token. Without a keychain (some Linux sessions, dev) we fall back to plaintext.
 */
function tripbuddyWriteSession(session: TripSession): void {
  const plain = JSON.stringify({ ...session, v: TRIPBUDDY_SESSION_FORMAT })
  const payload = safeStorage.isEncryptionAvailable()
    ? JSON.stringify({ v: TRIPBUDDY_SESSION_FORMAT, sealed: safeStorage.encryptString(plain).toString('base64') })
    : plain
  try { writeFileSync(TRIPBUDDY_SESSION_FILE, payload, { mode: 0o600 }) } catch { /* best effort */ }
}
function tripbuddyReadSession(): TripSession | undefined {
  let raw: string
  try { raw = readFileSync(TRIPBUDDY_SESSION_FILE, 'utf8') } catch { return undefined }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (typeof parsed.sealed === 'string') {
      if (!safeStorage.isEncryptionAvailable()) return undefined
      return tripbuddySessionFrom(JSON.parse(safeStorage.decryptString(Buffer.from(parsed.sealed, 'base64'))) as Record<string, unknown>)
    }
    // Plaintext written by a build before the keychain sealing landed.
    return tripbuddySessionFrom(parsed)
  } catch {
    return undefined
  }
}
function tripbuddyClearSession(): void {
  try { rmSync(TRIPBUDDY_SESSION_FILE) } catch { /* already gone */ }
}
/** Apply a verified session to the shell: token env, grants, capability brief, model key. */
async function tripbuddyApplyVerifiedSession(session: TripSession, body: Record<string, unknown>): Promise<void> {
  tripbuddyLoggedIn = true
  tripbuddyToken = session.token
  // Host-side plugin guards (call-time entitlement checks) need the session
  // token; the Host child inherits this shell's environment.
  process.env.TRIPBUDDY_TOKEN = session.token
  tripbuddyReadEnvGrants(body)
  tripbuddyApplyRoleEnv()
  tripbuddyRememberSession(body)
  await tripbuddyApplyCapabilityBrief(body)
  await tripbuddyApplyRelayKey(session.token)
}
/**
 * Trade the stored refresh token for a fresh access token. Every successful redemption
 * also replaces the refresh token on disk, so a copied file stops working as soon as the
 * real client refreshes.
 */
async function tripbuddyRefreshStoredSession(session: TripSession): Promise<TripSession | undefined> {
  if (session.refreshToken === undefined) return undefined
  try {
    const { status, body } = await tripbuddyRequest('/api/session/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: session.refreshToken }),
    })
    if (status !== 200 || body?.ok !== true || typeof body.token !== 'string' || typeof body.refreshToken !== 'string') return undefined
    const next: TripSession = { token: body.token, refreshToken: body.refreshToken, user: session.user }
    tripbuddyWriteSession(next)
    return next
  } catch {
    return undefined
  }
}
/** Boot-time check of a stored session token; fail-closed (unreachable server keeps the gate shut). */
async function tripbuddyVerifyStoredSession(): Promise<void> {
  tripbuddyLoadSessionSnapshot()
  const stored = tripbuddyReadSession()
  if (stored === undefined) return
  let session = stored
  try {
    let { status, body } = await tripbuddyRequest(`/api/verify?token=${encodeURIComponent(session.token)}`, { method: 'GET' })
    if (status === 401) {
      // The access token lapsed (12h) — the refresh token is the whole point of this path.
      const refreshed = await tripbuddyRefreshStoredSession(session)
      if (refreshed !== undefined) {
        session = refreshed
        ;({ status, body } = await tripbuddyRequest(`/api/verify?token=${encodeURIComponent(session.token)}`, { method: 'GET' }))
        runtime.diagnostics.append('Travel auth: access token refreshed from the stored refresh token', 'info')
      } else {
        // 30 days are gone (or the session was revoked): ask for a password, once.
        tripbuddyClearSession()
      }
    }
    if (status === 200 && body?.ok === true) {
      await tripbuddyApplyVerifiedSession(session, body)
      // W16 trace: proves env grants were applied to this shell before Host composition.
      runtime.diagnostics.append(`Travel auth: stored session restored (env grants: ${Object.keys(tripbuddyEnvGrants).length})`, 'info')
    } else runtime.diagnostics.append('Travel auth: stored session rejected', 'info')
  } catch (error) {
    runtime.diagnostics.append(`Travel auth server unreachable during verify: ${String(error)}`, 'warn')
  }
}
/** The session is unusable: drop the file and ask for a password in the login window. */
function tripbuddyEndSession(reason: string): void {
  tripbuddyClearSession()
  tripbuddyLoggedIn = false
  tripbuddyToken = undefined
  delete process.env.TRIPBUDDY_TOKEN
  tripbuddyForgetRelayKey()
  runtime.diagnostics.append(`Travel auth: ${reason}`, 'warn')
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide()
  openControls('login')
}
/**
 * 30-minute heartbeat. Besides keeping the sliding window open while the app sits idle,
 * it is the only place that can notice an expired token *while* the app is running and
 * repair it silently — otherwise every plugin call would start failing with 401.
 */
async function tripbuddyKeepAlive(): Promise<void> {
  if (!tripbuddyLoggedIn || tripbuddyToken === undefined) return
  let status: number
  try {
    ;({ status } = await tripbuddyRequest(`/api/verify?token=${encodeURIComponent(tripbuddyToken)}`, { method: 'GET' }))
  } catch {
    return // network hiccup: keep the session, the next beat retries
  }
  if (status === 200) return
  if (status !== 401) return
  const stored = tripbuddyReadSession()
  const refreshed = stored === undefined ? undefined : await tripbuddyRefreshStoredSession(stored)
  if (refreshed === undefined) {
    tripbuddyEndSession('session expired and could not be refreshed')
    return
  }
  const { status: after, body } = await tripbuddyRequest(`/api/verify?token=${encodeURIComponent(refreshed.token)}`, { method: 'GET' })
  if (after !== 200 || body?.ok !== true) {
    tripbuddyEndSession('refreshed session was rejected')
    return
  }
  await tripbuddyApplyVerifiedSession(refreshed, body)
  runtime.diagnostics.append('Travel auth: session refreshed in place', 'info')
  // Host-side plugin guards read TRIPBUDDY_TOKEN from the environment the host child
  // copied at spawn; the refresh above only reached this shell. Without a restart the
  // guards keep verifying with the dead token and report every cloud plugin as
  // unauthorized until the next app restart.
  if (tripbuddyHostStarted) {
    runtime.busy = true; native.refresh()
    try { await runtime.restart() } catch (error) { runtime.diagnostics.append(String(error), 'error') }
    finally { runtime.busy = false; native.refresh() }
  }
  // Renderer plugins receive the token through the URL, so reload with the new one.
  if (mainWindow && !mainWindow.isDestroyed()) loadMainDocument(mainWindow, 'reload')
}
async function tripbuddyPerformLogin(username: string, password: string): Promise<void> {
  let result: Awaited<ReturnType<typeof tripbuddyRequest>>
  try {
    result = await tripbuddyRequest('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }) })
  } catch {
    throw new Error(t('无法连接登录服务，请检查网络后重试。', 'The sign-in service is unreachable. Check your connection and try again.'))
  }
  if (result.status !== 200 || result.body?.ok !== true || typeof result.body.token !== 'string') {
    const message = typeof result.body?.error === 'string' ? result.body.error : t('登录失败', 'Sign-in failed')
    throw new Error(message)
  }
  const loginUsername: string = String((result.body.user as { username?: unknown } | null)?.username ?? username)
  tripbuddyToken = result.body.token
  process.env.TRIPBUDDY_TOKEN = result.body.token
  tripbuddyReadEnvGrants(result.body)
  tripbuddyApplyRoleEnv()
  tripbuddyRememberSession(result.body)
  await tripbuddyApplyCapabilityBrief(result.body)
  await tripbuddyApplyRelayKey(result.body.token)
  tripbuddyWriteSession({
    token: result.body.token,
    refreshToken: typeof result.body.refreshToken === 'string' ? result.body.refreshToken : undefined,
    user: loginUsername,
  })
  runtime.diagnostics.append(`Travel auth: user ${username} signed in`, 'info')
}
/**
 * T12.1: hand the session token to the web app so client plugins can verify
 * entitlements (per-user plugin visibility) against the cloud themselves.
 */
function tripbuddyMainUrl(): string {
  if (!tripbuddyToken) return APP_URL
  const base = `${APP_URL}?tripbuddy_token=${encodeURIComponent(tripbuddyToken)}`
  // A passwordless cold start can outrun the network (proxies drop TLS mid-flight).
  // Hand the renderer the last known good authorization snapshot so plugins compose
  // instead of leaving the user on the bare host page; a later verify refreshes it.
  if (tripbuddySessionSnapshot === undefined) return base
  try {
    return `${base}&tripbuddy_session=${encodeURIComponent(JSON.stringify(tripbuddySessionSnapshot))}`
  } catch {
    return base
  }
}
/** Last authorization payload from a successful verify/login, kept on disk so a failed
 *  cold-start verify still composes every plugin the account is entitled to. */
function tripbuddyRememberSession(body: Record<string, unknown> | null): void {
  if (body === null || body.ok !== true) return
  tripbuddySessionSnapshot = body
  try { writeFileSync(TRIPBUDDY_GRANTS_FILE, JSON.stringify(body), 'utf8') } catch { /* best effort */ }
}
function tripbuddyLoadSessionSnapshot(): void {
  try {
    const parsed = JSON.parse(readFileSync(TRIPBUDDY_GRANTS_FILE, 'utf8')) as Record<string, unknown>
    if (parsed !== null && typeof parsed === 'object' && parsed.ok === true) tripbuddySessionSnapshot = parsed
  } catch { /* no snapshot yet */ }
}
/** T22: what the account may use, stated in the session prompt itself.
 *
 *  The app center is the only installation surface: the agent has no plugin_manager
 *  tool any more, and it cannot grant itself an entitlement. That leaves a hole when a
 *  user asks for a capability whose plugin is missing — with nothing telling it why, the
 *  model improvises (reads the profile, unpacks builtin tgz files, edits package.json,
 *  greps the reports of a previous run for evidence the tool "exists").
 *  This brief closes the hole: it names the plugins this account owns, says for each why
 *  it is unavailable, and states the one allowed next step (send the user to the app
 *  center). The shell only records the facts here — grants, catalog, profile location —
 *  because the plugin renders the text and re-renders it on every prompt assembly, so a
 *  plugin deleted in the app center disappears from the brief on the next turn. Keeping
 *  the payload on disk (instead of an environment string frozen at login) is what makes
 *  that possible; the path travels through the environment so plugin releases stay free
 *  of cloud URLs. */
const TRIPBUDDY_CAPABILITY_STATE_FILE = join(home, '.tripbuddy-capability.json')
process.env.TRIPBUDDY_CAPABILITY_STATE = TRIPBUDDY_CAPABILITY_STATE_FILE
/** TripBuddy: the first-use Workspace folder under the user home. An unpackaged run keeps its own
 *  folder so development never writes into the released product's Workspace; the Host reads
 *  this before it creates a Workspace, hence the environment hand-off. */
process.env.TRIPBUDDY_WORKSPACE_FOLDER = app.isPackaged ? 'TripBuddy' : 'TripBuddy Dev'
type TripCatalogItem = { name: string; displayName?: string; summary?: string; latestVersion?: string }
let tripbuddyCatalogCache: TripCatalogItem[] | undefined
/** Market catalog for the brief. Cached: it changes on release cadence, not per session. */
async function tripbuddyFetchCatalog(): Promise<TripCatalogItem[]> {
  if (tripbuddyCatalogCache !== undefined) return tripbuddyCatalogCache
  try {
    const provider = await fetch(`${TRIPBUDDY_AUTH_BASE}/manifest.json`, { signal: AbortSignal.timeout(4000) })
    const descriptor = await provider.json() as { transport?: { endpoint?: unknown } }
    const endpoint = descriptor.transport?.endpoint
    if (typeof endpoint !== 'string' || !endpoint.startsWith('https://')) return []
    const response = await fetch(endpoint, { signal: AbortSignal.timeout(4000) })
    const body = await response.json() as { items?: unknown }
    if (!Array.isArray(body.items)) return []
    const items: TripCatalogItem[] = []
    for (const raw of body.items) {
      if (raw === null || typeof raw !== 'object') continue
      const item = raw as Record<string, unknown>
      const name = typeof item.name === 'string' ? item.name : typeof item.id === 'string' ? item.id : undefined
      if (name === undefined || !/^[A-Za-z0-9._-]{1,80}$/.test(name)) continue
      items.push({
        name,
        ...(typeof item.displayName === 'string' ? { displayName: item.displayName } : {}),
        ...(typeof item.summary === 'string' ? { summary: item.summary } : {}),
        ...(typeof item.latestVersion === 'string' ? { latestVersion: item.latestVersion } : {})
      })
    }
    tripbuddyCatalogCache = items
    return items
  } catch { return [] }
}
function tripbuddyComposeCapabilityState(body: Record<string, unknown>, catalog: TripCatalogItem[]): Record<string, unknown> {
  const list = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
  // Granted plugins whose build is not published (pending_test / testing). The release
  // gate only opens them for the super admin, so for everyone else a restart cannot
  // load them — the brief must say "waiting for the administrator", not "restart".
  const meta = Array.isArray(body.plugin_meta) ? body.plugin_meta : []
  const testing = meta
    .filter((raw): raw is Record<string, unknown> => raw !== null && typeof raw === 'object')
    .filter((row) => row.releaseState === 'testing' || row.releaseState === 'pending_test')
    .map((row) => row.name)
    .filter((name): name is string => typeof name === 'string')
  return {
    ok: true,
    updatedAt: new Date().toISOString(),
    user: body.user ?? null,
    profileDir: join(home, 'profiles', tripbuddyActiveProfileName()),
    plugins: list(body.plugins),
    disabled: list(body.disabled),
    loaded: list(body.loaded),
    testing,
    catalog
  }
}
async function tripbuddyApplyCapabilityBrief(body: Record<string, unknown> | null): Promise<void> {
  if (body === null || body.ok !== true) return
  try {
    const catalog = await tripbuddyFetchCatalog()
    const state = tripbuddyComposeCapabilityState(body, catalog)
    writeFileSync(TRIPBUDDY_CAPABILITY_STATE_FILE, JSON.stringify(state, undefined, 2), 'utf8')
    runtime.diagnostics.append(`TripBuddy prompt: capability state refreshed (${catalog.length} catalog item(s))`, 'info')
  } catch (error) {
    runtime.diagnostics.append(`TripBuddy prompt: brief skipped (${error instanceof Error ? error.message : String(error)})`, 'warn')
  }
}
/** The gated startup chain: recovery > login > onboarding > start. */
/**
 * T16 built-in pipeline: plugins flagged "built-in" ship inside the app package
 * (builtin-plugins/ + builtin-plugins.json). Before the Host first starts, sync the
 * active profile to the manifest: copy each tgz into the home's builtin-cache and
 * add/upgrade its file: dependency + bundle row; remove entries that left the
 * manifest. No manifest or no drift → zero work, no startup delay. Best effort:
 * failures append a diagnostic and never block the Host from starting.
 */
/**
 * Where the packaged built-in plugin manifest lives. A development launch keeps it in the
 * Desktop package; a packaged build copies it to the payload root, which Electron Builder
 * unpacks beside the archive — neither of those is `dirname(NEXT_PACKAGE)` once packed, so
 * probe the plausible roots and take the first that actually carries the manifest.
 */
function resolveBuiltinPluginsDir(): string {
  const candidates = [
    join(root, 'builtin-plugins'),
    unpackedPath(join(app.getAppPath(), 'builtin-plugins')),
    join(app.getAppPath(), 'builtin-plugins'),
    unpackedPath(join(root, 'builtin-plugins')),
    join(process.resourcesPath, 'builtin-plugins'),
  ]
  for (const candidate of candidates) {
    try {
      if (existsSync(join(candidate, 'builtin-plugins.json'))) return candidate
    } catch { /* a missing root is not an error: try the next one */ }
  }
  return candidates[0] ?? ''
}
const BUILTIN_PLUGINS_DIR = resolveBuiltinPluginsDir()
// The Host (and its admin-console bundle) inherits this to locate the built-in plugin
// manifest for the "设为内置" action; see tb-plugin-admin-console host routes.
process.env.TRIPBUDDY_BUILTIN_PLUGINS_DIR = BUILTIN_PLUGINS_DIR
const BUILTIN_CACHE_DIR = join(home, 'builtin-cache')
type BuiltinManifestEntry = { name: string, version: string, file: string }
function runBuiltinPnpm(args: string[], cwd: string, timeoutMs: number): Promise<void> {
  const invocation = bundledPnpmInvocation(dirname(NEXT_PACKAGE))
  return new Promise<void>((resolvePnpm, rejectPnpm) => {
    const child = spawn(invocation.command, [...invocation.args, ...args], {
      cwd, env: { ...process.env, ...invocation.env }, windowsHide: true, stdio: 'ignore',
    })
    const timer = setTimeout(() => { child.kill() }, timeoutMs)
    child.once('error', error => { clearTimeout(timer); rejectPnpm(error) })
    child.once('close', code => {
      clearTimeout(timer)
      if (code === 0) resolvePnpm()
      else rejectPnpm(new Error(`pnpm ${args.join(' ')} exited with code ${String(code)}`))
    })
  })
}
async function ensureBuiltinPlugins(): Promise<void> {
  let raw: unknown
  try { raw = JSON.parse(readFileSync(join(BUILTIN_PLUGINS_DIR, 'builtin-plugins.json'), 'utf8')) } catch (error) {
    runtime.diagnostics.append(`TripBuddy builtin: no manifest at ${BUILTIN_PLUGINS_DIR} (${String(error)})`, 'warn')
    return
  }
  if (!Array.isArray(raw) || raw.length === 0) return
  // The manifest lists `{ name, version, file }`. A bare tarball name is accepted too, so a
  // hand-edited manifest still installs something instead of silently shipping no built-ins.
  const entryOf = (value: unknown): BuiltinManifestEntry | undefined => {
    if (typeof value === 'string') {
      const file = value.trim()
      const match = /^([a-z0-9][a-z0-9._-]*?)-\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\.tgz$/i.exec(file)
      const name = match?.[1] ?? ''
      return name === '' ? undefined : { name, version: '', file }
    }
    if (value !== null && typeof value === 'object') {
      const { name, version, file } = value as Partial<BuiltinManifestEntry>
      if (typeof name !== 'string' || typeof file !== 'string') return undefined
      return { name, version: typeof version === 'string' ? version : '', file }
    }
    return undefined
  }
  const entries = raw.map(entryOf).filter((e): e is BuiltinManifestEntry => e !== undefined
    && /^[a-z0-9][a-z0-9._-]{1,62}$/i.test(e.name)
    && /^[\w.@-]+\.tgz$/i.test(e.file))
  // Nothing usable is a broken build, not an empty list: say so instead of starting without
  // the app center and the account plugin and leaving the user to guess.
  if (entries.length === 0) {
    runtime.diagnostics.append(`TripBuddy builtin: manifest at ${BUILTIN_PLUGINS_DIR} lists ${String(raw.length)} entr${raw.length === 1 ? 'y' : 'ies'} but none is usable (expected { name, version, file })`, 'warn')
    return
  }
  let active = 'tb-profile'
  try { active = String(JSON.parse(readFileSync(join(home, 'desktop-next.json'), 'utf8')).active ?? active) } catch { /* fall back to default profile */ }
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(active)) return
  const profileDir = join(home, 'profiles', active)
  const pkgPath = join(profileDir, 'package.json')
  let pkg: Record<string, unknown>
  try { pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as Record<string, unknown> } catch { return }
  pkg.dependencies ??= {}
  const dependencies = pkg.dependencies as Record<string, string>
  pkg.dsh ??= {}
  const dsh = pkg.dsh as Record<string, unknown>
  dsh.profile ??= {}
  const profile = dsh.profile as Record<string, unknown>
  profile.bundles ??= []
  const bundles = profile.bundles as string[]
  // The profile lives at <home>/profiles/<name>, the cache at <home>/builtin-cache:
  // two levels up from the profile directory, and home-relative so a moved home keeps working.
  const specOf = (file: string): string => `file:../../builtin-cache/${file}`
  const isBuiltinSpec = (spec: unknown): boolean => typeof spec === 'string' && spec.includes('/builtin-cache/')
  const wanted = new Set(entries.map(entry => entry.name))
  // Built-ins are app code, not marketplace plugins: the installer is the only channel that
  // updates them, so a profile always runs the tarball that shipped with this build. Nothing
  // else may pin a built-in — a market copy would silently outlive the installer.
  const missing = entries.filter(entry => dependencies[entry.name] === undefined || !bundles.includes(entry.name))
  const outdated = entries.filter(entry => dependencies[entry.name] !== undefined && dependencies[entry.name] !== specOf(entry.file))
  const stale = Object.entries(dependencies).filter(([dep, spec]) => isBuiltinSpec(spec) && !wanted.has(dep))
  if (missing.length === 0 && outdated.length === 0 && stale.length === 0) return
  runtime.diagnostics.append(`TripBuddy builtin: seeding ${String(missing.length)} and refreshing ${String(outdated.length)} built-in plugin(s) into profile ${active}`, 'info')
  try { mkdirSync(BUILTIN_CACHE_DIR, { recursive: true }) } catch (error) { runtime.diagnostics.append(`TripBuddy builtin: cache directory unavailable: ${String(error)}`, 'warn'); return }
  const installing = [...missing, ...outdated.filter(entry => !missing.some(other => other.name === entry.name))]
  for (const entry of installing) {
    try {
      copyFileSync(join(BUILTIN_PLUGINS_DIR, entry.file), join(BUILTIN_CACHE_DIR, entry.file))
      // An already-declared spec whose cache file is gone (a version removed from the cache
      // after an interrupted update) breaks every pnpm operation in this profile: pnpm
      // re-resolves all direct dependencies and exits on the missing file, so this very
      // refresh could never succeed and the profile stays stuck, taking every app-center
      // install down with it. Re-point the spec at the tarball copied above before pnpm runs;
      // the target always exists from here on, so a later failure leaves no dangling spec.
      if (dependencies[entry.name] !== undefined && dependencies[entry.name] !== specOf(entry.file)) {
        dependencies[entry.name] = specOf(entry.file)
        writeFileSync(pkgPath, JSON.stringify(pkg, undefined, 2) + '\n')
      }
      await runBuiltinPnpm(['add', specOf(entry.file)], profileDir, 180_000)
      dependencies[entry.name] = specOf(entry.file)
      if (!bundles.includes(entry.name)) bundles.push(entry.name)
      writeFileSync(pkgPath, JSON.stringify(pkg, undefined, 2) + '\n')
    } catch (error) { runtime.diagnostics.append(`TripBuddy builtin: install ${entry.name} failed: ${String(error)}`, 'warn') }
  }
  for (const [dep] of stale) {
    try {
      await runBuiltinPnpm(['remove', dep], profileDir, 120_000)
      delete dependencies[dep]
      const index = bundles.indexOf(dep)
      if (index >= 0) bundles.splice(index, 1)
      writeFileSync(pkgPath, JSON.stringify(pkg, undefined, 2) + '\n')
    } catch (error) { runtime.diagnostics.append(`TripBuddy builtin: remove ${dep} failed: ${String(error)}`, 'warn') }
  }
}

/**
 * Built-in plugin sync with a deadline. Seeding shells out to the bundled pnpm, so a slow or
 * broken package manager must never hold the Host back: after the deadline the chain continues
 * and the user simply starts without the built-in plugins.
 */
function builtinPluginsReady(timeoutMs = 20_000): Promise<void> {
  const settled = ensureBuiltinPlugins().catch(error => {
    runtime.diagnostics.append(`TripBuddy builtin: sync failed: ${String(error)}`, 'warn')
  })
  return Promise.race([
    settled,
    new Promise<void>(resolveTimeout => {
      const timer = setTimeout(() => {
        runtime.diagnostics.append(`TripBuddy builtin: sync still running after ${String(timeoutMs)}ms; starting the Host without waiting`, 'warn')
        resolveTimeout()
      }, timeoutMs)
      void settled.finally(() => { clearTimeout(timer) })
    }),
  ])
}

/** Gate line for a plugin the cloud serves: the server-side release_state switches an
 *  already-installed build off (T27), and the backend maps the role's grant into the env. */
function releaseGateCloud(env: string): string {
  return `  disabled: !!js "process.env.${env} !== '1'"`
}
/** Gate line for a plugin that exists only on this machine: a `link:` / `file:` dependency
 *  the creator mode installed and the cloud has never heard of. No release state and no
 *  grant can exist for it, so the cloud gate would shut it for its own author at the next
 *  start. Making plugins is an administrator's job (creator mode), so such a plugin is
 *  composed for administrators only; every other account on this machine gets nothing. */
function releaseGateLocal(env: string): string {
  return `  disabled: !!js "process.env.${env} !== '1' && process.env.TRIPBUDDY_USER_ROLE !== 'super_admin' && process.env.TRIPBUDDY_USER_ROLE !== 'admin'"`
}
/** Either gate line, in the exact shape the two functions above write it. */
const RELEASE_GATE_LINE = /^ {2}disabled: !!js "process\.env\.TRIPBUDDY_ENABLE_[A-Z0-9_]+ !== '1'(?: && process\.env\.TRIPBUDDY_USER_ROLE !== '[a-z_]+')*"$/m
const RELEASE_GATE_HEADER = /^- id:\s*([A-Za-z0-9._-]+)\s*$/

/** Plan A (T27): every market-installed plugin gets a compose-time gate line, so the
 *  server-side release_state really switches an already-installed build off:
 *    pending_test -> gate shut for everybody, testing -> only the super admin,
 *    released -> whoever the role grants (the backend maps that into env_grants).
 *  A plugin installed from a local folder instead of the cloud gets the administrator
 *  gate (releaseGateLocal). Built-ins ship with the app and are never gated here.
 *  Idempotent and cheap: run before the first Host start and again on every sign-in,
 *  because the gate is read when the Host composes for the account that just signed in. */
function tripbuddyEnsureReleaseGates(): void {
  try {
    let active = TRIPBUDDY_PROFILE
    try {
      const state = JSON.parse(readFileSync(join(home, 'desktop-next.json'), 'utf8')) as { active?: unknown }
      if (typeof state.active === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(state.active)) active = state.active
    } catch { /* first run: no desktop-next.json yet */ }
    const profileDir = join(home, 'profiles', active)
    const pkgFile = join(profileDir, 'package.json')
    if (!existsSync(pkgFile)) return
    const pkg = JSON.parse(readFileSync(pkgFile, 'utf8')) as { dependencies?: Record<string, string> }
    const builtin = new Set(['tb-plugin-trip-account', 'tb-plugin-trip-store'])
    const specs = Object.entries(pkg.dependencies ?? {})
      .filter(([name]) => name.startsWith('tb-plugin-') && !builtin.has(name))
    // No early return when specs is empty: a profile with every cloud plugin uninstalled
    // still needs its stale gate lines pruned below.
    const patchFile = join(profileDir, 'cordis.patch.yml')
    const text = existsSync(patchFile) ? readFileSync(patchFile, 'utf8') : ''
    // Same rule as the model route: a layer that is not one block sequence is rebuilt, never
    // extended, so a half-broken file cannot spread its damage into the gate entries.
    const document = readOverlay(text)
    const lines = document.shape === 'unsafe' ? [] : [...document.lines]

    // Desired gate for every installed plugin: id -> the line that expresses it. A cloud
    // build is an http(s) tarball; anything else (link:, file:) was installed from disk.
    const wanted = new Map<string, string>()
    for (const [dep, spec] of specs) {
      const env = 'TRIPBUDDY_ENABLE_' + dep.replace(/^tb-plugin-/, '').replace(/[^A-Za-z0-9]/g, '_').toUpperCase()
      let id = dep.replace(/^tb-plugin-/, '')
      const own = join(profileDir, 'node_modules', dep, 'cordis.patch.yml')
      if (existsSync(own)) {
        const hit = readFileSync(own, 'utf8').match(/- id:\s*([A-Za-z0-9._-]+)/)
        const found = hit?.[1]
        if (found !== undefined) id = found
      }
      wanted.set(id, /^https?:\/\//i.test(spec) ? releaseGateCloud(env) : releaseGateLocal(env))
    }

    // Drop gates whose plugin is gone, and rewrite the ones whose plugin changed hands (a
    // local link replaced by the cloud build, or the other way round). Without the pruning
    // an uninstalled plugin kept a stale `- id: x` line and the Host warned
    // `patch: entry "x" not found` on every start. Only lines in the shape this function
    // writes are touched; a hand-written entry for the same id is left alone.
    const kept: string[] = []
    let removed = 0
    let switched = 0
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? ''
      const id = RELEASE_GATE_HEADER.exec(line)?.[1]
      if (id !== undefined && RELEASE_GATE_LINE.test(lines[index + 1] ?? '')) {
        const gate = wanted.get(id)
        if (gate === undefined) {
          index += 1
          removed += 1
          continue
        }
        if (gate !== lines[index + 1]) {
          kept.push(line, gate)
          index += 1
          switched += 1
          continue
        }
      }
      kept.push(line)
    }

    let added = 0
    for (const [id, gate] of wanted) {
      const existing = new RegExp(`^- id:\\s*${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'm')
      if (existing.test(kept.join('\n'))) continue
      kept.push(`- id: ${id}`, gate)
      added += 1
    }

    if (added > 0 || removed > 0 || switched > 0 || document.shape === 'unsafe') {
      const next = kept.length > 0 ? `${kept.join('\n')}\n` : '[]\n'
      writeOverlay(patchFile, { text: next, removed, repaired: document.shape === 'unsafe' || document.droppedFlowRoot }, {
        backup: document.shape === 'unsafe',
        log: (message, level) => runtime.diagnostics.append(`TripBuddy gates: ${message}`, level),
      })
      runtime.diagnostics.append(`TripBuddy gates: ${String(added)} added, ${String(removed)} removed, ${String(switched)} switched in ${active}`, 'info')
    }
  } catch (error) {
    runtime.diagnostics.append(`TripBuddy gates: skipped (${error instanceof Error ? error.message : String(error)})`, 'warn')
  }
}

/**
 * T33: point the model provider at our gateway. The profile patch is the last layer over
 * the bundled composition, so writing the route here beats both the shipped default and
 * any older hand edit (`provider: zy-token` from a developer profile, for instance) that
 * would otherwise keep the Models page pointed at the vendor API.
 *
 * The catalog is declared explicitly: the adapter only trusts an upstream `/models`
 * listing when the endpoint is the official origin, and ours is not — so the shell asks
 * the gateway what it serves (`tripbuddyRelayModels`) and writes the answer here. A model
 * added in the relay therefore appears after the next login or app start; if the gateway
 * is unreachable the two ids our channel has always served are written instead.
 */
/** Ids this function owns; a stale copy of either block is replaced wholesale. */
const RELAY_MODEL_ROUTE_IDS = ['llm-deepseek', 'agent-default-model'] as const
/** The catalog used when the gateway cannot be reached; ids our channel has always served. */
const RELAY_MODEL_FALLBACK: readonly TripBuddyRelayModel[] = [
  { id: 'deepseek-chat', name: 'TripBuddy Chat', contextWindow: TRIPBUDDY_MODEL_CONTEXT, inputModalities: ['text'] },
  { id: 'deepseek-reasoner', name: 'TripBuddy Reasoner', contextWindow: TRIPBUDDY_MODEL_CONTEXT, inputModalities: ['text'] },
]
function relayModelRoute(models: readonly TripBuddyRelayModel[]): readonly string[] {
  if (models.length === 0) {
    return [
      '# TripBuddy: the gateway currently serves no models (channel removed?), so the picker',
      '# stays empty and a send fails with a plain "no model" instead of a 503 for a model',
      '# that no longer exists.',
      '- id: llm-deepseek',
      '  config:',
      `    baseURL: ${TRIPBUDDY_RELAY_BASE_URL}`,
      `    apiKeyEnv: ${TRIPBUDDY_RELAY_KEY_VAR}`,
      '    thinking: enabled',
      '    reasoningEffort: high',
      '    models: []',
    ]
  }
  const lines = [
    '# TripBuddy: models go through our gateway, so a call spends this account\'s relay',
    '# quota instead of a vendor key. The key never lands on disk: the shell parks it in the',
    '# Host environment at login (TRIPBUDDY_RELAY_KEY) and the credentials seam resolves the',
    '# reference from there.',
    '- id: llm-deepseek',
    '  config:',
    `    baseURL: ${TRIPBUDDY_RELAY_BASE_URL}`,
    `    apiKeyEnv: ${TRIPBUDDY_RELAY_KEY_VAR}`,
    '    thinking: enabled',
    '    reasoningEffort: high',
    '    models:',
  ]
  for (const model of models) {
    lines.push(
      `      - id: ${model.id}`,
      `        name: ${model.name}`,
      `        contextWindow: ${String(model.contextWindow)}`,
      `        inputModalities: [${model.inputModalities.map(m => `"${m}"`).join(', ')}]`,
    )
  }
  const preferred = models.find(model => model.id === 'deepseek-chat') ?? models[0]
  lines.push(
    '- id: agent-default-model',
    '  config:',
    '    provider: tripbuddy-official',
    `    model: ${preferred?.id ?? 'deepseek-chat'}`,
    '    reasoningEffort: high',
  )
  return lines
}
function tripbuddyEnsureModelRoute(models?: readonly TripBuddyRelayModel[]): boolean {
  const route = relayModelRoute(models ?? RELAY_MODEL_FALLBACK)
  try {
    const active = tripbuddyActiveProfileName()
    const profileDir = join(home, 'profiles', active)
    if (!existsSync(join(profileDir, 'package.json'))) return false
    const patchFile = join(profileDir, 'cordis.patch.yml')
    const text = existsSync(patchFile) ? readFileSync(patchFile, 'utf8') : ''
    // Merge, never extend: a new Profile's layer is comments plus a lone `[]`, which is already a
    // finished document. Appending entries to it produced the two-document file that stopped the
    // Host from booting (beta 27), so the composer rebuilds the layer as one block sequence.
    const composed = composeOverlay(text, RELAY_MODEL_ROUTE_IDS, route)
    if (composed.text === text) return false
    writeOverlay(patchFile, composed, {
      backup: composed.repaired,
      log: (message, level) => runtime.diagnostics.append(`TripBuddy models: ${message}`, level),
    })
    runtime.diagnostics.append(`TripBuddy models: route written to ${active} (${String(composed.removed)} replaced${composed.repaired ? ', layer rebuilt' : ''})`, 'info')
    return true
  } catch (error) {
    runtime.diagnostics.append(`TripBuddy models: skipped (${error instanceof Error ? error.message : String(error)})`, 'warn')
    return false
  }
}

/**
 * Beta 27 could leave a Profile layer holding `[]` and our entries in one document, and the Host
 * then refuses to boot on every start. Rebuild it before the Host is asked to read it, so an
 * affected install comes back on the first start after this update instead of sitting on the
 * recovery screen until somebody deletes a file by hand.
 * @returns Whether the layer had to be rebuilt.
 */
function tripbuddyRepairOverlay(): boolean {
  try {
    const active = tripbuddyActiveProfileName()
    const patchFile = join(home, 'profiles', active, 'cordis.patch.yml')
    if (!existsSync(patchFile)) return false
    const text = readFileSync(patchFile, 'utf8')
    if (readOverlay(text).shape !== 'unsafe') return false
    // Keep a route in place: the startup chain refreshes it from the catalog a moment later, but
    // a comments-only file would read back as `null` rather than as the array a layer must be.
    const composed = composeOverlay(text, RELAY_MODEL_ROUTE_IDS, relayModelRoute(RELAY_MODEL_FALLBACK))
    writeOverlay(patchFile, composed, {
      backup: true,
      log: (message, level) => runtime.diagnostics.append(`TripBuddy overlay: ${message}`, level),
    })
    runtime.diagnostics.append(`TripBuddy overlay: rebuilt ${active} before the Host started (${String(composed.removed)} replaced)`, 'warn')
    return true
  } catch (error) {
    runtime.diagnostics.append(`TripBuddy overlay: repair skipped (${error instanceof Error ? error.message : String(error)})`, 'warn')
    return false
  }
}

/** Point the Host's conversation and storage roots at the signed-in account's directory.
 *  The roots are read when the Host composes, so this only has to be in place before it starts;
 *  the account itself is carried by the environment and changes with every sign-in. */
function tripbuddyEnsureAccountDataRoots(): void {
  try {
    const active = tripbuddyActiveProfileName()
    const profileDir = join(home, 'profiles', active)
    if (!existsSync(join(profileDir, 'package.json'))) return
    const patchFile = join(profileDir, 'cordis.patch.yml')
    const text = existsSync(patchFile) ? readFileSync(patchFile, 'utf8') : ''
    const composed = composeOverlay(text, ACCOUNT_DATA_IDS, accountDataOverlay())
    if (composed.text === text) return
    writeOverlay(patchFile, composed, {
      backup: composed.repaired,
      log: (message, level) => runtime.diagnostics.append(`TripBuddy data: ${message}`, level),
    })
    runtime.diagnostics.append(`TripBuddy data: conversation roots follow the account in ${active} (${String(composed.removed)} replaced${composed.repaired ? ', layer rebuilt' : ''})`, 'info')
  } catch (error) {
    runtime.diagnostics.append(`TripBuddy data: roots skipped (${error instanceof Error ? error.message : String(error)})`, 'warn')
  }
}
/** Hand the account what earlier versions kept in the shared roots. Before the first Host start
 *  only: the Host holds these files open while it runs, and a later sign-in restarts the Host
 *  rather than starting it. Safe Mode keeps its own disposable home and must not touch the real one. */
function tripbuddyClaimLegacyData(): void {
  const account = tripbuddyAccountDirectory
  if (account === undefined || runtime.safeMode) return
  const claim = claimLegacyAccountData(home, account)
  if (claim.moved.length > 0) runtime.diagnostics.append(`TripBuddy data: moved ${String(claim.moved.length)} shared item(s) into accounts/${account} (${claim.moved.join(', ')})`, 'info')
  if (claim.skipped.length > 0) runtime.diagnostics.append(`TripBuddy data: left ${String(claim.skipped.length)} shared item(s) in place, the account already has them (${claim.skipped.join(', ')})`, 'info')
  if (!claim.claimed) runtime.diagnostics.append(`TripBuddy data: ${String(claim.pending.length)} shared item(s) are still open and move on the next start (${claim.pending.join(', ')})`, 'warn')
}

async function tripbuddyStartupChain(): Promise<void> {
  // A layer beta 27 wrote as two documents stops the Host before it can even report; rebuild it
  // first so this launch starts normally instead of stopping at the recovery screen again.
  const layerRepaired = tripbuddyRepairOverlay()
  if (runtime.recoveryMode && !layerRepaired) { openControls('recovery'); return }
  if (!tripbuddyLoggedIn) { openControls('login'); return }
  if (onboarding) { openControls('onboarding'); return }
  if (!tripbuddyHostStarted) {
    tripbuddyHostStarted = true
    tripbuddyEnsureReleaseGates()
    tripbuddyEnsureAccountDataRoots()
    tripbuddyClaimLegacyData()
    // The catalog needs the relay key, so the key comes first and the route follows it.
    try { await tripbuddyApplyRelayKey(tripbuddyToken ?? '').catch(() => {}) } catch {}
    tripbuddyEnsureModelRoute(await tripbuddyRelayModels())
    // Wait for the Host before the window: a first run installs the built-in plugins first,
    // and a shell that boots against a Host still on its way lands on the recovery screen.
    try {
      await tripbuddyApplyPluginSecrets(tripbuddyToken ?? '').catch(() => {})
      await builtinPluginsReady()
      await runtime.start()
    } catch (error) { runtime.diagnostics.append(String(error), 'error') }
  }
  openMain()
}
let relaunch: string[] | undefined
let installingUpdate = false
/** A later launch must not open a window on the data directory the startup prompt may reject. */
let confirmingDataDirectory = false
let systemProxy: DesktopSystemProxyProbe = {}
let hostEnvironmentReady: Promise<void> | undefined
let windowsLanguage = 'en'
const require = createRequire(NEXT_PACKAGE)
const webRoot = dirname(require.resolve('@deepseek-ai/dsh-web-frontend/dist/index.html'))
const version = (JSON.parse(readFileSync(NEXT_PACKAGE, 'utf8')) as { version: string }).version
/** The dsh runtime beside this shell; a development tree may hoist it elsewhere, and the packaged check then reports it. */
let dshVersion: string | undefined
try { dshVersion = readInstalledPackageVersion(root, '@deepseek-ai/dsh') } catch { /* Not installed beside the shell; only diagnostics lose the field. */ }
// Local-only Crashpad, started before any child process exists, so renderers, the GPU process and the
// Node-mode Host inherit its handler. Dumps stay beside the normal launch, never in Safe Mode's
// disposable state.
const crashDumps = join(normalElectronData, 'Crashpad')
if (ownsInstance) {
  try {
    app.setPath('crashDumps', crashDumps)
    startCrashReporting(crashReporter, { productName: 'TripBuddy', version, dsh: dshVersion })
  } catch (error) { console.error('Local crash reporting is unavailable', error) }
}
// Finder and Dock launches carry no login-shell exports. Reading them takes one login shell's startup
// and no Electron API, so it overlaps Electron's own startup; the Host still waits for the result.
const shellEnvironment = ownsInstance ? readShellEnvironment() : undefined
const language = (): 'zh' | 'en' => windowsLanguage.toLowerCase().startsWith('zh') ? 'zh' : 'en'
const t = (zh: string, en: string): string => language() === 'zh' ? zh : en
/** The official account plugin's embedded Platform page; the Host supplies its grant and the application renderer asks for pages. */
const platformView = new DesktopPlatformView(join(root, 'lib', 'preload-platform-account.cjs'),
  () => language() === 'zh' ? 'zh_CN' : 'en_US', process.platform === 'darwin' || process.platform === 'win32' ? process.platform : null, dshVersion)
/** The bundled interpreter payload of this CPU: beside the archive when packaged, prepared by `prepare:runtime` in development. */
const primaryRuntime = join(app.isPackaged ? join(process.resourcesPath, 'runtime') : join(root, '.desktop-build', 'runtime'), process.arch, 'primary-runtime')
/** TripBuddy: advertise the bundled Python to Host-side plugin drivers (login helpers) that spawn it. */
{
  const bundledPython = join(primaryRuntime, 'dependencies', 'python', process.platform === 'win32' ? 'python.exe' : 'bin/python3')
  if (existsSync(bundledPython)) process.env.TRIPBUDDY_PYTHON = bundledPython
}
/**
 * TripBuddy: seed the product profile on a fresh install.
 *
 * The runtime resolves its active Profile from `<home>/desktop-next.json` at construction time and
 * falls back to the stock `desktop` profile, which carries neither the account gate nor the app
 * center — a freshly installed machine would open a bare DSH window. Seed `tb-profile` only when it
 * does not exist yet, so an existing install (or a Profile the operator deliberately selected)
 * keeps its own choice.
 */
const TRIPBUDDY_PROFILE = 'tb-profile'
function ensureTravelProfile(): void {
  try {
    const profiles = new NextProfiles(home)
    if (!existsSync(join(home, 'profiles', TRIPBUDDY_PROFILE, 'package.json'))) {
      profiles.ensure(TRIPBUDDY_PROFILE)
      profiles.select(TRIPBUDDY_PROFILE)
    }
    // The sign-in gate replaces the upstream first-run wizard. Without this flag a fresh
    // install signs in and then lands on the wizard instead of the Host, so record the
    // profile as onboarded rather than only creating it.
    try { if (profiles.onboardingRequired(TRIPBUDDY_PROFILE)) profiles.finishOnboarding(TRIPBUDDY_PROFILE) } catch (error) { console.error('Travel profile onboarding seed failed', error) }
  } catch (error) {
    // Fall back to the default Profile: a broken seed must never stop the application from opening.
    console.error('Travel profile seed failed', error)
  }
}
ensureTravelProfile()
const runtime = new NextDesktopRuntime({
  home, root, primaryRuntime, executable: process.execPath, addresses: () => [...desktopLanAddresses()], systemProxy: () => systemProxy,
  prepareEnvironment: () => prepareHostEnvironment(),
  memoryProbe: {
    appMetrics: () => app.getAppMetrics(),
    system: () => {
      // On Windows, Chromium reports GlobalMemoryStatusEx's page-file figures as swap: the commit
      // limit and the commit still available, which run out before physical memory does (#1511).
      const memory = process.platform === 'win32' ? process.getSystemMemoryInfo() : undefined
      return { total: totalmem(), free: freemem(),
        ...(memory === undefined ? {} : { commitLimit: memory.swapTotal * 1024, commitFree: memory.swapFree * 1024 }) }
    },
  },
  ...(safeModeRequested ? { stateHome: electronData } : {}),
  certificate: async addresses => {
    try {
      return await createLanHttpsCertificate(electronData, addresses, {
        available: () => safeStorage.isEncryptionAvailable() && (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text'),
        seal: bytes => safeStorage.encryptString(Buffer.from(bytes).toString('utf8')),
        open: bytes => Buffer.from(safeStorage.decryptString(Buffer.from(bytes)), 'utf8'),
      })
    } catch (error) {
      runtime.diagnostics.append(lanHttpsCertificateDiagnostic(error), 'warn')
      throw error
    }
  },
  onFailure: () => { if (app.isReady()) openControls('recovery') },
  onChange: () => {
    if (!app.isReady()) return
    if (runtime.backend.state.phase === 'ready') rendererRecovery?.booted()
    native.refresh()
  },
  onRestart: () => run({ type: 'restart' }),
  onTerminal: () => run({ type: 'terminal' }),
  onNotification: notification => native.notify(notification),
  onPlatformSession: session => platformView.setSession(session),
  onPlatformLogin: (request) => {
    if (quitting || !app.isReady()) return
    if (request.action === 'close') {
      platformLogin.close()
      if (request.focus) openMain()
      return
    }
    const url = platformLoginUrl(request.url)
    // A system browser reaches the Host's loopback callback only while browser access is on;
    // otherwise the built-in window replays the callback with the native credentials.
    if (runtime.state().browserUrl !== null) {
      void shell.openExternal(url).catch(error => runtime.diagnostics.append(String(error), 'warn'))
    } else platformLogin.open(url)
  },
  onPermission: async (action, permission) => {
    if (quitting) throw new Error('Desktop is shutting down')
    const snapshot = permissions.query(permission)
    // Host calls reveal the permission dialog on every platform; only a user click there may prompt
    // the OS. Platforms without an OS request or settings shortcut still receive the dialog, which
    // reports the current status, because silence would leave the request without any visible answer.
    if (action === 'open-settings' || action === 'request' && snapshot.status !== 'granted') {
      openSettings('permissions')
    }
    return snapshot
  },
})
if (ownsInstance) runtime.diagnostics.crashDumps = crashDumps
runtime.diagnostics.append(`TripBuddy: default Workspace folder ${process.env.TRIPBUDDY_WORKSPACE_FOLDER}`, 'info')
const platformLogin = new PlatformLoginWindow({
  BrowserWindow, session: partition => session.fromPartition(partition), host: () => runtime.auth,
  parent: () => mainWindow, title: () => t('登录 DeepSeek', 'Sign in to DeepSeek'), dark: () => nativeTheme.shouldUseDarkColors,
  warn: error => runtime.diagnostics.append(String(error), 'warn'),
})
const native = new NativeDesktop({ root, language: () => windowsLanguage, state, window: () => mainWindow,
  show: openMain, run, warn: error => runtime.diagnostics.append(String(error), 'warn') })
const permissions = createNativePermissions()
const updateInstaller = new NextUpdateInstaller({ platform: process.platform, executable: process.execPath,
  language: () => windowsLanguage,
  log: error => runtime.diagnostics.append(String(error), 'warn') })
const updates = new NextUpdates({ version, platform: process.platform, packaged: app.isPackaged, userData: electronData,
  arch: process.platform === 'darwin' ? macUpdateArch(process.arch, app.runningUnderARM64Translation) : undefined,
  request: (url, init) => net.fetch(url, { ...init, credentials: 'omit' }),
  artifactRequest: createArtifactRequest(),
  changed: () => { if (app.isReady() && !quitting) { native.refresh(); broadcastUpdate() } },
  available: nextVersion => {
    if (app.isReady() && !quitting) {
      native.notifyUpdate(nextVersion, () => {
        void promptAvailableUpdate().catch(error => runtime.diagnostics.append(String(error), 'warn'))
      })
    }
  },
  log: error => runtime.diagnostics.append(String(error), 'warn'),
  prepare: (path, nextVersion, directory, signal) => updateInstaller.prepare(path, nextVersion, directory, signal),
  install: async () => {
    runtime.busy = true; native.refresh()
    try {
      await updateInstaller.stage()
      if (!quitting) { installingUpdate = true; app.quit() }
    } finally { runtime.busy = false; if (!quitting) native.refresh() }
  },
})

/** Push the current update state to every Desktop window for the Settings carrier. Windows that
 *  are gone are skipped: `getAllWindows` may still list a closing one during an install. */
function broadcastUpdate(): void {
  if (!app.isReady() || quitting) return
  const presentation = presentUpdate(updates.snapshot())
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(IPC.updatesPresentation, presentation)
  }
}

ipcMain.handle(IPC.updatesStatus, event => {
  assertSender(event, mainWindow, APP_URL)
  return presentUpdate(updates.snapshot())
})

ipcMain.handle(IPC.updatesOpen, async event => {
  assertSender(event, mainWindow, APP_URL)
  if (quitting || runtime.busy) return
  // One click on the pill does what the tray item with the same label does: check, download, or
  // install-and-restart. `performCommand` owns the platform guards and progress reporting.
  const action = updateAction(updates.snapshot())
  if (action === undefined) return
  await performCommand({}, action, 'native')
})

/** Draw a notice inside the app window. The model menu can be a separate surface, so the
 *  confirmation has to come from the window that stays on screen rather than from the caller. */
async function tripbuddyNotice(options: NoticeOptions): Promise<number> {
  if (!mainWindow || mainWindow.isDestroyed()) return -1
  return await showNotice(mainWindow.webContents, options)
}

/** Conversation-environment readiness, reported by the account plugin's live census
 *  (GET /api/trip-account/environment): visible tool count plus the plugin fiber states. */
interface TripbuddyEnvironmentSnapshot {
  tools?: unknown
  fibers?: { total?: unknown, active?: unknown, pending?: unknown, failed?: unknown }
}

/** The window opens as soon as the Host process is ready, but plugin fibers keep composing after
 *  that and tools register one fiber at a time. A message sent in that gap reaches the model with
 *  a partial tool list, and the user only learns about it from the "tools updated" line on the
 *  NEXT turn. Poll the census and keep a small pill on screen until the environment settles. */
let tripbuddyEnvironmentGeneration = 0

function tripbuddyInvalidateEnvironmentWatch(): void {
  tripbuddyEnvironmentGeneration += 1
}

async function tripbuddyEnvironmentPill(text: string, settled: boolean): Promise<void> {
  const window = mainWindow
  if (!window || window.isDestroyed()) return
  const script = `(function(){
    let node = document.getElementById('tripbuddy-env-pill')
    if (${JSON.stringify(settled)}) {
      if (node) {
        if (${JSON.stringify(text)} === '') { node.remove(); return true }
        node.textContent = ${JSON.stringify(text)}
        node.style.opacity = '0'
        setTimeout(function(){ var pill = document.getElementById('tripbuddy-env-pill'); pill && pill.remove() }, 600)
      }
      return true
    }
    if (node) { node.textContent = ${JSON.stringify(text)}; node.style.opacity = '1'; return true }
    node = document.createElement('div')
    node.id = 'tripbuddy-env-pill'
    node.setAttribute('role', 'status')
    node.textContent = ${JSON.stringify(text)}
    node.style.cssText = 'position:fixed;left:50%;bottom:132px;transform:translateX(-50%);padding:8px 14px;border-radius:10px;background:rgba(17,24,39,0.92);color:#fff;font-size:12.5px;line-height:1.4;z-index:2147483000;pointer-events:none;transition:opacity 0.45s ease;white-space:nowrap'
    document.body.appendChild(node)
    return true
  })()`
  await window.webContents.executeJavaScript(script, true).catch(() => {})
}

async function tripbuddyProbeEnvironment(): Promise<TripbuddyEnvironmentSnapshot | undefined> {
  const auth = runtime.auth
  if (!runtime.backend.host || !auth) return undefined
  try {
    const request = new Request('dsh-app://app/api/trip-account/environment', { headers: { [NATIVE_ACCESS_HEADER]: auth.token } })
    const response = await forwardWebRequest(request, auth.url, auth.cookie, auth.token)
    if (response.status !== 200) {
      runtime.diagnostics.append(`TripBuddy environment: probe returned ${String(response.status)}`, 'warn')
      return undefined
    }
    try {
      return await response.json() as TripbuddyEnvironmentSnapshot
    } catch (error) {
      runtime.diagnostics.append(`TripBuddy environment: probe json failed (${String(error)})`, 'warn')
      return undefined
    }
  } catch { return undefined }
}

/** Start watching after the renderer mounts. Each new watch invalidates the previous one. */
function tripbuddyWatchEnvironment(): void {
  const generation = ++tripbuddyEnvironmentGeneration
  const startedAt = Date.now()
  let lastTools = -1
  let stable = 0
  const settle = (tools: number, reason: string): void => {
    runtime.diagnostics.append(`TripBuddy environment: ready (${String(tools)} tools, ${reason}, ${String(Date.now() - startedAt)} ms)`, 'info')
    const zh = windowsLanguage.toLowerCase().startsWith('zh')
    void tripbuddyEnvironmentPill(zh ? `对话环境已就绪 · ${String(tools)} 个工具` : `Environment ready · ${String(tools)} tools`, true).catch(() => {})
    if (generation === tripbuddyEnvironmentGeneration) tripbuddyEnvironmentGeneration += 1
  }
  const stop = (): void => {
    if (generation === tripbuddyEnvironmentGeneration) tripbuddyEnvironmentGeneration += 1
    void tripbuddyEnvironmentPill('', true).catch(() => {})
  }
  const poll = async (): Promise<void> => {
    if (generation !== tripbuddyEnvironmentGeneration || quitting) { void tripbuddyEnvironmentPill('', true).catch(() => {}); return }
    const window = mainWindow
    if (!window || window.isDestroyed()) { stop(); return }
    const elapsed = Date.now() - startedAt
    if (elapsed > 40_000) { stop(); return }
    if (!runtime.backend.host || !runtime.auth) { stop(); return }
    const snapshot = await tripbuddyProbeEnvironment()
    if (generation !== tripbuddyEnvironmentGeneration) return
    if (snapshot === undefined) {
      // The route appears once the account plugin's fiber composes; keep waiting for it.
      setTimeout(() => { void poll() }, 400).unref?.()
      return
    }
    const fibers = snapshot.fibers ?? {}
    const pending = Number(fibers.pending ?? 0)
    const total = Number(fibers.total ?? 0)
    const tools = Number(snapshot.tools ?? 0)
    // Fast path: every fiber settled. Slow path: some fiber never settles (say an MCP
    // server still retrying without a token) — once the visible tool count has held
    // steady for a few probes the environment is as ready as it will ever be.
    stable = tools === lastTools ? stable + 1 : 0
    lastTools = tools
    if (total > 0 && (pending === 0 || (tools > 0 && stable >= 3))) {
      settle(tools, pending === 0 ? `${String(total)} fibers settled` : `${String(pending)} fiber(s) still settling, tool count stable`)
      return
    }
    const zh = windowsLanguage.toLowerCase().startsWith('zh')
    await tripbuddyEnvironmentPill(zh
      ? (tools > 0 ? `正在准备对话环境，已加载 ${String(tools)} 个工具…` : '正在准备对话环境…')
      : (tools > 0 ? `Preparing the environment · ${String(tools)} tools loaded…` : 'Preparing the environment…'), false)
    setTimeout(() => { void poll() }, 400).unref?.()
  }
  void poll()
}

/** Refresh the model menu on demand. The written route is only read when the Host starts, so a
 *  changed catalog offers the ordinary restart instead of a live swap. */
ipcMain.handle(IPC.modelsRefresh, async event => {
  assertSender(event, mainWindow, APP_URL)
  if (!tripbuddyLoggedIn) return { ok: false, error: '请先登录 TripBuddy 账号' }
  // A key that failed to arrive at login (the relay was briefly unavailable) would leave the
  // menu empty until the app restarts. Refreshing is an explicit user action, so retry the key
  // here before asking the catalog again.
  if (!process.env[TRIPBUDDY_RELAY_KEY_VAR]) {
    const stored = tripbuddyReadSession()
    if (stored?.token) await tripbuddyApplyRelayKey(stored.token)
  }
  const models = await tripbuddyRelayModels()
  if (models === undefined) {
    // Nothing to decide: report it in passing, keep the current configuration.
    await tripbuddyNotice({ title: '模型服务暂时不可用', body: '模型配置保持不变，稍后再试。' })
    return { ok: false, error: '模型服务暂时不可用，模型配置保持不变，稍后再试' }
  }
  if (!tripbuddyEnsureModelRoute(models)) {
    if (models.length > 0) {
      await tripbuddyNotice({ title: '模型列表已是最新', body: `当前 ${String(models.length)} 个模型。` })
    } else {
      await tripbuddyNotice({ title: '暂无可用模型', body: '模型服务暂时没有可用的模型，请稍后再试。' })
    }
    return { ok: true, count: models.length, changed: false }
  }
  // The route file is read when the Host composes, so a changed catalog needs a Host
  // restart. Restart the Host in place (same path re-login uses) instead of relaunching
  // the whole application: the window stays open and only the Host drops for ~2s.
  const apply = await tripbuddyNotice({
    title: `模型列表有更新（${String(models.length)} 个模型）`,
    body: '应用新列表需要重启后台服务（约 2 秒，窗口不会关闭），正在运行的任务会中断。选「稍后」则下次启动应用时生效。',
    buttons: ['立即应用', '稍后'],
    cancelId: 1,
  })
  if (apply !== 0) return { ok: true, count: models.length, changed: true, applied: false }
  runtime.busy = true; native.refresh()
  try { await runtime.restart() } catch (error) { runtime.diagnostics.append(String(error), 'error') }
  finally { runtime.busy = false; native.refresh() }
  if (mainWindow && !mainWindow.isDestroyed()) void loadMainDocument(mainWindow, 'reload').catch(() => {})
  return { ok: true, count: models.length, changed: true, applied: true }
})

function state(): DesktopState {
  // A broken in-app choice is still a choice that "Restore default" can remove.
  const usingDefaultDirectory = dataSource !== 'desktop' && !dataLocation.error
  let recovery: DesktopState['recovery']
  try {
    const repair = runtime.recovery.repairBackup(runtime.selected)
    recovery = { bundles: [], checkpoints: runtime.recovery.checkpoints(runtime.selected),
      ...(repair === null ? {} : { repairBackup: { id: repair.id, created: repair.created, fileCount: repair.fileCount, totalBytes: repair.totalBytes } }),
      profileDirectory: runtime.profiles.directory(runtime.selected), usingDefaultDirectory, diagnosticsFile, notice: recoveryNotice }
    try { recovery.bundles = runtime.recovery.bundles(runtime.selected) } catch (error) { recovery.error = String(error) }
  } catch (error) {
    recovery = { bundles: [], checkpoints: [], profileDirectory: join(home, 'profiles', runtime.selected),
      usingDefaultDirectory, error: String(error), diagnosticsFile, notice: recoveryNotice }
  }
  return { ...runtime.state(), recovery, dataDirectory: { source: dataSource, environmentHome: environmentHome === undefined ? null : resolve(environmentHome) },
    onboarding, ...(onboarding ? { onboardingComputerUse } : {}), platform: process.platform, version,
    ...(['darwin', 'win32', 'linux'].includes(process.platform) ? { updates: updates.snapshot() } : {}),
    trayAvailable: native.available, notificationsAvailable: Notification.isSupported() }
}
function run(value: DesktopCommand): void { void command(value, 'native').catch(error => runtime.report(error)) }

function assertSender(event: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>, owner: BrowserWindow | undefined, origin: string): void {
  if (!owner || owner.isDestroyed() || event.sender !== owner.webContents
    || event.senderFrame !== owner.webContents.mainFrame || !event.senderFrame.url.startsWith(origin)) throw new Error('Rejected Next IPC sender')
}
function assertDesktopSender(event: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>): void {
  if (event.sender === mainWindow?.webContents) assertSender(event, mainWindow, APP_URL)
  else assertSender(event, shellWindow, 'dsh-app://shell/')
}
/**
 * Carry the effective palette into the Platform login page, as upstream Desktop does.
 * `system` resolves through `nativeTheme.shouldUseDarkColors`, which follows the theme
 * source preload-theme.ts publishes.
 * @param authorizeUrl - authorization URL already validated by host-process.ts.
 * @returns the URL carrying `theme=light` or `theme=dark`.
 */
function platformLoginUrl(authorizeUrl: string): string {
  const url = new URL(authorizeUrl)
  url.searchParams.set('theme', nativeTheme.shouldUseDarkColors ? 'dark' : 'light')
  return url.href
}
function show(window: BrowserWindow): void {
  if (quitting || window.isDestroyed()) return
  if (window.isMinimized()) window.restore()
  window.show(); window.focus()
}
/**
 * Windows caption buttons never paint a fill of their own. Upstream fills them with the sidebar
 * color, which matches only the official caption band: full-window surfaces such as the official
 * onboarding and Platform sign-in pages paint that strip in the base background, leaving the
 * buttons a different shade. Transparent buttons show whatever the page paints beneath them, and
 * Electron derives their hover and press tint from the native theme rather than from this fill.
 */
const WINDOWS_CAPTION_FILL = '#00000000'

const MAIN_WINDOW_WIDTH = 1280
const MAIN_WINDOW_HEIGHT = 840
const MAIN_WINDOW_MIN_WIDTH = 800
const MAIN_WINDOW_MIN_HEIGHT = 580
/** Moves, resizes and zoom animations settle for this long before the main window is captured. */
const MAIN_WINDOW_STATE_DELAY_MS = 250
let settledMainWindowState: MainWindowState | undefined
let storedMainWindowState: MainWindowState | undefined
let mainWindowStateTimer: ReturnType<typeof setTimeout> | undefined

function restoreMainWindowState(): MainWindowState | undefined {
  try {
    storedMainWindowState = mainWindowState.read()
    if (storedMainWindowState === undefined) return undefined
    const { bounds, maximized } = storedMainWindowState
    const workArea = screen.getDisplayMatching(bounds).workArea
    return { bounds: fitMainWindowBounds(bounds, workArea, { width: MAIN_WINDOW_MIN_WIDTH, height: MAIN_WINDOW_MIN_HEIGHT }), maximized }
  } catch (error) {
    runtime.diagnostics.append(`failed to restore main-window state: ${error instanceof Error ? error.message : String(error)}`, 'warn')
    return undefined
  }
}

function persistMainWindowState(window: BrowserWindow): void {
  if (mainWindowStateTimer !== undefined) { clearTimeout(mainWindowStateTimer); mainWindowStateTimer = undefined }
  const state = captureMainWindowState(window, settledMainWindowState, process.platform)
  settledMainWindowState = state
  if (state === undefined || (storedMainWindowState !== undefined && sameMainWindowState(state, storedMainWindowState))) return
  try {
    mainWindowState.write(state)
    storedMainWindowState = state
  } catch (error) {
    runtime.diagnostics.append(`failed to save main-window state: ${error instanceof Error ? error.message : String(error)}`, 'warn')
  }
}

function scheduleMainWindowState(window: BrowserWindow): void {
  if (mainWindowStateTimer !== undefined) clearTimeout(mainWindowStateTimer)
  mainWindowStateTimer = setTimeout(() => persistMainWindowState(window), MAIN_WINDOW_STATE_DELAY_MS)
  mainWindowStateTimer.unref()
}

function createWindow(preload: string, primary = false): BrowserWindow {
  const restored = primary ? restoreMainWindowState() : undefined
  if (primary) settledMainWindowState = restored
  const window = new BrowserWindow({ width: MAIN_WINDOW_WIDTH, height: MAIN_WINDOW_HEIGHT, minWidth: MAIN_WINDOW_MIN_WIDTH, minHeight: MAIN_WINDOW_MIN_HEIGHT,
    ...(restored?.bounds ?? {}),
    show: false, title: 'TripBuddy',
    ...(process.platform !== 'darwin' ? { icon: unpackedPath(join(root, 'build', process.platform === 'win32' ? 'app-icon.ico' : 'app-icon.png')) } : {}),
    ...(!primary ? auxiliaryWindowChromeOptions() : {}),
    ...(process.platform === 'win32' && primary ? {
      titleBarStyle: 'hidden' as const,
      titleBarOverlay: { height: WINDOWS_TITLEBAR_HEIGHT, color: WINDOWS_CAPTION_FILL,
        symbolColor: nativeTheme.shouldUseDarkColors ? '#f9fafb' : '#0f1115' },
    } : {}),
    ...(process.platform === 'darwin' ? {
      ...(primary ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 16, y: 18 } } : {}),
      vibrancy: runtime.preferences.macosMaterial === 'transparent' ? 'sidebar' as const : undefined,
      visualEffectState: 'active' as const, backgroundColor: '#00000000',
    } : {}),
    // `webviewTag` only on the application document: every attachment is still refused unless
    // `DesktopBrowserGuests` issued the lease, and the guest itself never gets the tag.
    webPreferences: { preload: join(root, 'lib', preload), contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: primary },
  })
  // TripBuddy: the vendored web app stamps its own suffix ("… — DeepSeek Harness") onto
  // document.title; rewrite it in the shell so the window caption stays on-brand.
  if (primary) {
    window.on('page-title-updated', (event, title) => {
      event.preventDefault()
      window.setTitle(title.replaceAll('DeepSeek Harness', 'TripBuddy'))
    })
  }
  let intervalStart = Date.now()
  let count = 0
  let failureCount = 0
  // The Host log otherwise misses client slot failures: the renderer can retire
  // an entry (and its portalled dialog) without crashing the Electron process.
  window.webContents.on('console-message', (event, _level, legacyMessage) => {
    // Electron versions differ: older runtimes pass the message as the third
    // argument, newer ones put it on the event. Never assume either exists.
    const message = typeof legacyMessage === 'string' ? legacyMessage : event?.message
    if (typeof message !== 'string') return
    const level = typeof event?.level === 'string' ? event.level : _level
    const failure = level === 'error' || level === 3 || message.includes('[next-ui-error]') || message.includes('slot entry crashed') || message.includes('slot factory occurrence crashed')
    if (!failure && !runtime.preferences.developerLogging) return
    if (Date.now() - intervalStart >= 1000) { intervalStart = Date.now(); count = 0; failureCount = 0 }
    const currentCount = failure ? ++failureCount : ++count
    if (currentCount > 100) {
      if (currentCount === 101) runtime.diagnostics.record({ source: 'renderer', event: 'console.rate-limited', level: 'warn' })
      return
    }
    runtime.diagnostics.record({ source: 'renderer', event: 'console', level: failure ? 'error' : level === 'warning' || level === 2 ? 'warn' : 'info',
      message: message.slice(0, 8192), developer: !failure, fields: { webContentsId: window.webContents.id } })
  })
  window.once('ready-to-show', () => {
    const maximize = restored?.maximized === true && !quitting && !window.isDestroyed()
    // Windows and Linux show a hidden window maximized at once. A macOS zoom of a hidden window
    // leaves it beside the Stage Manager strip instead, so macOS zooms after the first show.
    if (maximize && process.platform !== 'darwin') window.maximize()
    show(window)
    if (maximize && process.platform === 'darwin') window.maximize()
  })
  applyWindowMaterial(window, runtime.preferences)
  if (primary) {
    window.webContents.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && input.key === ',' && (input.control || input.meta) && !input.alt) { event.preventDefault(); openControls() }
    })
    window.on('close', event => {
      persistMainWindowState(window)
      if (!quitting && runtime.preferences.closeToTray && native.available) { event.preventDefault(); window.hide() }
      else if (!quitting) { event.preventDefault(); app.quit() }
    })
    const schedule = (): void => scheduleMainWindowState(window)
    window.on('move', schedule).on('resize', schedule).on('maximize', schedule).on('unmaximize', schedule)
  }
  const openExternal = (url: string): void => {
    try { if (['https:', 'http:', 'mailto:'].includes(new URL(url).protocol)) void shell.openExternal(url).catch(error => runtime.report(error)) } catch { /* Ignore malformed external links. */ }
  }
  // Pages open their windows in the system browser, except the Relay sign-in popup the LiveShare owner page opens.
  const ownerLogin = primary ? liveshareOwnerLogin : undefined
  window.webContents.setWindowOpenHandler((details) => {
    if (ownerLogin?.accepts(details)) return { action: 'allow', overrideBrowserWindowOptions: ownerLogin.windowOptions(window) }
    openExternal(details.url)
    return { action: 'deny' }
  })
  if (ownerLogin !== undefined) {
    window.webContents.on('did-create-window', (child) => {
      ownerLogin.guard(child.webContents, { hostOrigin: () => runtime.auth === undefined ? undefined : new URL(runtime.auth.url).origin, openExternal })
    })
  }
  window.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(primary ? APP_URL : SHELL_URL)) { event.preventDefault(); openExternal(url) }
  })
  window.webContents.on('will-redirect', (event, url) => { if (!url.startsWith(primary ? APP_URL : SHELL_URL)) event.preventDefault() })
  // The official Desktop pops the same editing menu: native roles without shortcut
  // labels, availability from Chromium, and Windows labels in the application language.
  installEditingContextMenu(window.webContents, window, {
    platform: process.platform,
    labels: () => resolveDesktopLocale(windowsLanguage).messages,
    menu: () => Menu,
  })
  return window
}

function openSettings(page: DesktopSettingsPage = 'general'): void {
  if (quitting) return
  if (!tripbuddyLoggedIn) { openControls('login'); return }
  if (onboarding) { openControls('onboarding'); return }
  if (runtime.recoveryMode || runtime.state().phase === 'error') { openControls('recovery'); return }
  pendingSettings = page
  openMain()
  mainWindow?.webContents.send(IPC.settingsOpen)
}

function openControls(page: 'general' | 'profiles' | 'create-profile' | 'tools' | 'recovery' | 'permissions' | 'onboarding' | 'login' = 'general'): void {
  if (quitting) return
  if (page === 'general' || page === 'tools' || page === 'permissions') { openSettings(page === 'permissions' ? 'permissions' : 'general'); return }
  if (page === 'recovery' && !runtime.safeMode && !runtime.recoveryMode) {
    rendererRecovery?.stop()
    runtime.recoveryMode = true
    onboarding = false
    // Destroy bypasses the normal close-to-tray/app-quit handler.
    const previousMain = mainWindow
    mainWindow = undefined
    replacingWindow = true
    try { previousMain?.destroy() } finally { replacingWindow = false }
    const stopping = runtime.backend.stop().finally(() => {
      if (recoveryStopping === stopping) recoveryStopping = undefined
    })
    recoveryStopping = stopping
    void stopping.catch(error => runtime.diagnostics.append(String(error), 'error'))
    native.refresh()
  }
  const locale = nativeLocale.resolve(runtime.selected, windowsLanguage)
  windowsLanguage = locale
  const url = `${SHELL_URL}?locale=${locale}&platform=${process.platform}&frame=${auxiliaryWindowHasCustomFrame()}#${page}`
  const resize = (window: BrowserWindow): void => {
    const creating = page === 'create-profile' || page === 'login'
    window.setResizable(!creating)
    window.setMinimumSize(creating ? 420 : 680, creating ? 330 : 560)
    window.setSize(creating ? 480 : page === 'onboarding' ? 1040 : 850, creating ? (page === 'login' ? 500 : 360) : page === 'onboarding' ? 720 : 800)
    if (process.platform === 'darwin') window.setWindowButtonPosition?.({ x: 16, y: page === 'onboarding' ? 18 : 12 })
    applyWindowMaterial(window, runtime.preferences)
  }
  if (shellWindow && !shellWindow.isDestroyed()) {
    if (page === 'onboarding' && shellWindow.webContents.getURL() === url) { show(shellWindow); return }
    resize(shellWindow)
    void shellWindow.loadURL(url).catch(error => runtime.diagnostics.append(String(error), 'error'))
    show(shellWindow); return
  }
  shellWindow = createWindow('preload-shell.cjs')
  resize(shellWindow)
  shellWindow.on('closed', () => { shellWindow = undefined })
  void shellWindow.loadURL(url).catch(error => runtime.diagnostics.append(String(error), 'error'))
}
function openMain(): void {
  if (quitting || confirmingDataDirectory) return
  if (runtime.recoveryMode || runtime.state().phase === 'error') { openControls('recovery'); return }
  if (!tripbuddyLoggedIn) { openControls('login'); return }
  if (onboarding) { openControls('onboarding'); return }
  if (mainWindow && !mainWindow.isDestroyed()) { show(mainWindow); return }
  mainWindow = createWindow('preload-app.cjs', true)
  const owner = mainWindow
  rendererHealthy = false
  // The guest owner installs its own navigation, crash and destruction release paths.
  browserGuests.bind(owner, (guest, name) => desktopShortcuts!.attachGuest(owner, guest, name))
  desktopShortcuts!.attach(owner)
  resetRendererRecovery(owner)
  mainWindow.on('closed', () => {
    if (mainWindow !== owner) return
    rendererRecovery?.stop()
    mainWindow = undefined; onboardingSurfaceActive = false
  })
  mainWindow.webContents.on('did-start-navigation', (details, _url, inPlace, isMain) => {
    if (!isMain || inPlace || mainWindow !== owner) return
    const pending = pendingNavigation?.owner === owner ? pendingNavigation : undefined
    if (pending) pendingNavigation = undefined
    const cause = pending?.cause ?? 'page'
    rendererDocumentId = randomUUID()
    // Every document records who started it, so a reload without recovery records is still attributable.
    runtime.diagnostics.record({ source: 'renderer', event: 'renderer.navigation', fields: { cause, initiator: details.initiator ? 'frame' : 'none' } })
    rendererRecovery?.navigating(cause)
  })
  mainWindow.webContents.on('did-finish-load', () => {
    if (mainWindow !== owner) return
    rendererRecovery?.loaded()
    if (runtime.backend.state.phase === 'ready') rendererRecovery?.booted()
  })
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    if (quitting || mainWindow !== owner || owner.isDestroyed() || runtime.recoveryMode) return
    // Preserve the native exit code even when automatic recovery succeeds.
    runtime.diagnostics.record({ source: 'renderer', event: 'process-gone', level: 'error', fields: { reason: details.reason, exitCode: details.exitCode } })
    if (details.reason === 'clean-exit') return
    runtime.memory.incident({ process: 'renderer', reason: details.reason, exitCode: details.exitCode })
    failRenderer(owner, new Error(`Renderer: ${details.reason}`))
  })
  mainWindow.webContents.on('preload-error', (_event, _path, error) => failRenderer(owner, error))
  mainWindow.webContents.on('did-fail-load', (_event, code, message, _url, isMain) => {
    if (isMain && code !== -3) failRenderer(owner, new Error(message))
  })
  void loadMainDocument(owner, 'open').catch(error => failRenderer(owner, error))
}

function resetRendererRecovery(owner: BrowserWindow): void {
  rendererRecovery?.stop()
  rendererDocumentId = randomUUID()
  rendererRecovery = new NextRendererRecovery({
    available: () => !quitting && !runtime.recoveryMode && mainWindow === owner && !owner.isDestroyed() && runtime.backend.state.phase !== 'error',
    reload: () => loadMainDocument(owner, 'recovery'),
    exhausted: detail => runtime.report(new Error(`Renderer recovery exhausted: ${detail}`), rendererHealthy ? 'renderer-runtime' : 'renderer-startup'),
    healthy: () => { rendererHealthy = true },
    record: (event, fields) => {
      runtime.diagnostics.record({ source: 'renderer', event, fields })
      // Every mounted main document starts a fresh readiness watch: plugin fibers compose
      // after the window opens, and the census pill tells the user when chat is actually ready.
      if (event === 'renderer.ready') tripbuddyWatchEnvironment()
    },
  })
}

function failRenderer(owner: BrowserWindow, error: unknown): void {
  if (quitting || runtime.recoveryMode || mainWindow !== owner || owner.isDestroyed()) return
  rendererRecovery?.fail(error instanceof Error ? error.message : String(error))
}
/** Cancelled or retired window navigations are not Host failures. */
async function loadMainDocument(owner: BrowserWindow, cause: Exclude<DesktopNavigationCause, 'page'>): Promise<void> {
  const pending = { owner, cause }
  pendingNavigation = pending
  try { await owner.loadURL(tripbuddyMainUrl()) } catch (error) {
    if (quitting || owner.isDestroyed() || mainWindow !== owner) return
    const failure = error as { code?: string; errno?: number }
    if (failure?.code === 'ERR_ABORTED' || failure?.errno === -3) return
    throw error
  } finally {
    // A load that settles before its navigation starts must not claim the page's next navigation.
    if (pendingNavigation === pending) pendingNavigation = undefined
    // The main window survives logins and reloads, and every loadURL() appends to the
    // session history. Without this the browser back affordances (mouse XButton1,
    // Alt+Left) can walk into a previous account's session URL, which still carries
    // that account's access token. The app is a single document; nothing legitimate
    // ever needs to go back.
    try { owner.webContents.navigationHistory.clear() } catch { /* best-effort on older runtimes */ }
  }
}

async function reloadMain(): Promise<void> {
  onboardingSurfaceActive = false
  const existing = mainWindow
  openMain()
  // A newly created window already started its first navigation in openMain().
  if (existing && existing === mainWindow && !existing.isDestroyed()) {
    resetRendererRecovery(existing)
    await loadMainDocument(existing, 'reload').catch(error => failRenderer(existing, error))
  }
}

/**
 * Raise the window a modal dialog must belong to, and return it as its owner.
 *
 * Electron's `dialog.*` overloads that take no `BrowserWindow` open an unowned
 * top-level window. On Windows that window disables nothing and is ordered
 * against every other top-level window, so one click on the app sends the
 * prompt behind it leaving no taskbar hint and no visual trace. Every recovery
 * action waits on `confirmed()` before it touches a single file, so an occluded
 * prompt is indistinguishable from an action that hung forever: no file change,
 * no diagnostic line, no error, and no timeout to end it. Owning the dialog
 * makes it window-modal, which is what the recovery UI's own busy state already
 * promises the user.
 *
 * Recovery, safe mode and onboarding all run in `shellWindow` while
 * `mainWindow` is destroyed, and `shellWindow` is only open while the user is
 * looking at it, so preferring it puts the prompt on the surface that raised it.
 *
 * @returns the owning window, or `undefined` when no window is alive and an
 *   unowned dialog is the only thing left.
 */
function raiseDialogOwner(): BrowserWindow | undefined {
  for (const window of [shellWindow, mainWindow]) {
    if (window === undefined || window.isDestroyed()) continue
    show(window)
    return window
  }
  return undefined
}

async function confirmed(message: string, detail = t('将停止当前 Host，正在运行的任务会被中断。', 'This stops the current Host and interrupts running tasks.')): Promise<boolean> {
  const owner = raiseDialogOwner()
  const options = { type: 'question' as const, title: 'TripBuddy', message, detail,
    buttons: [t('继续', 'Continue'), t('取消', 'Cancel')], defaultId: 1, cancelId: 1 }
  const result = await (owner === undefined ? dialog.showMessageBox(options) : dialog.showMessageBox(owner, options))
  return result.response === 0 && !quitting
}
/** Explain a folder choice that overlaps the installation; true opens the folder dialog again. */
async function chooseAgain(purpose: ProgramDirectoryPurpose, overlap: ProgramDirectoryOverlap, owner: BrowserWindow | undefined): Promise<boolean> {
  const text = programDirectoryRefusal(purpose, overlap, program, language())
  const options = { type: 'warning' as const, title: text.title, message: text.message, detail: text.detail,
    buttons: [...text.buttons], defaultId: 0, cancelId: 1, noLink: true }
  const result = await (owner === undefined ? dialog.showMessageBox(options) : dialog.showMessageBox(owner, options))
  return result.response === 0 && !quitting
}
/** Say where Profile repair saved the previous configuration before the relaunch opens Desktop setup. */
async function announceRepair(backup: string): Promise<void> {
  const owner = raiseDialogOwner()
  const options = { type: 'info' as const, title: 'TripBuddy', message: t('Profile 已修复', 'Profile repaired'),
    detail: t(`修复前的配置已备份到：\n${backup}\n\n应用将重启并打开设置向导，请重新选择插件市场、远程控制等功能。如需撤销修复，可在恢复助手的“快速恢复”页恢复修复前的配置。`,
      `The previous configuration was backed up to:\n${backup}\n\nThe app will restart and open the setup wizard, where you can choose Market, remote control and other features again. To undo the repair, restore the previous configuration from Quick recovery in the recovery assistant.`),
    buttons: [t('重启', 'Restart'), t('在文件夹中显示', 'Show in Folder')], defaultId: 0, cancelId: 0 }
  const result = await (owner === undefined ? dialog.showMessageBox(options) : dialog.showMessageBox(owner, options))
  if (result.response === 1) shell.showItemInFolder(backup)
}
function confirmLanAccess(): Promise<boolean> {
  return confirmed(
    t('允许局域网 HTTPS 访问？', 'Allow LAN access over HTTPS?'),
    t('同一网络中的设备可以连接。请仅向可信设备分享登录链接，并在设备上核对和信任 CA 证书。', 'Devices on your local network can connect. Share login links only with trusted devices, and verify and trust the CA certificate on each device.'),
  )
}
/** Linux packages are not installed in the app: open the release page, which carries every package format. */
function openUpdateDownload(version: string | undefined): void {
  void shell.openExternal(releaseNotesUrl(version)).catch(error => runtime.diagnostics.append(String(error), 'warn'))
}
async function promptAvailableUpdate(): Promise<void> {
  if (quitting || runtime.busy) return
  const snapshot = updates.snapshot()
  const manual = process.platform === 'linux'
  if (snapshot.phase !== 'available' || !snapshot.installable && !manual) return
  const choice = await tripbuddyNotice({
    title: updateLabel(snapshot, windowsLanguage),
    body: manual ? manualUpdateHint(windowsLanguage) : t('下载完成后可一键安装并重启。', 'When the download finishes, choose Install and restart.'),
    buttons: [manual ? t('前往下载', 'Open download page') : t('下载更新', 'Download update'), t('稍后', 'Later')],
    cancelId: 1,
  })
  if (choice !== 0 || quitting) return
  if (manual) openUpdateDownload(snapshot.version)
  else if (!runtime.busy) void updates.download()
}
/** The application menu's About box, drawn by the shell itself: the product name and the running
 *  version, in the same card every other TripBuddy notice uses. */
async function showAbout(): Promise<void> {
  if (quitting) return
  await tripbuddyNotice({
    title: t('关于 TripBuddy', 'About TripBuddy'),
    body: t(`版本 V${app.getVersion()}`, `Version V${app.getVersion()}`),
    buttons: [t('确定', 'OK')],
  })
}

async function openPath(path: string): Promise<void> { const error = await shell.openPath(path); if (error) throw new Error(error) }

async function command(value: unknown, source: 'app' | 'shell' | 'native' = 'app'): Promise<boolean | void> {
  if (!value || typeof value !== 'object' || !('type' in value)) throw new Error('Invalid Next command')
  const input = value as Record<string, unknown>
  const type = input.type
  if (typeof type !== 'string') throw new Error('Invalid Next command')
  // Match Stable's restartRequest lifetime: share an in-flight request and
  // release it after success, cancellation or failure so recovery can retry.
  if (['safe-mode', 'normal-mode', 'recover', 'restart', 'rollback', 'repair-global', 'restart-app', 'restart-recovery'].includes(type)) {
    if (recoveryRequest !== undefined) return recoveryRequest
    const request = loggedCommand(input, type, source).finally(() => {
      if (recoveryRequest === request) recoveryRequest = undefined
    })
    recoveryRequest = request
    return request
  }
  return loggedCommand(input, type, source)
}

async function loggedCommand(input: Record<string, unknown>, type: string, source: 'app' | 'shell' | 'native'): Promise<boolean | void> {
  // Each action replaces the previous action's failure notice; the failure recovery shows stays.
  runtime.actionFailure = ''
  const end = runtime.diagnostics.operation('electron.commands', type, { caller: source }, true)
  try { const result = await performCommand(input, type, source); end(); return result } catch (error) { end(error); throw error }
}

async function performCommand(input: Record<string, unknown>, type: string, source: 'app' | 'shell' | 'native'): Promise<boolean | void> {
  if (type === 'confirm-lan') return confirmLanAccess()
  if (type === 'about') { await showAbout(); return }
  if (type === 'controls') {
    if (input.page !== undefined && (typeof input.page !== 'string' || !['general', 'profiles', 'create-profile', 'tools', 'recovery', 'permissions'].includes(input.page))) throw new Error('Invalid controls page')
    openControls(input.page as Parameters<typeof openControls>[0]); return
  }
  if (type === 'close-controls') { shellWindow?.close(); return }
  if (type === 'trip-login') {
    if (typeof input.username !== 'string' || typeof input.password !== 'string' || !input.username.trim() || !input.password) throw new Error('Invalid login request')
    if (tripbuddyLoginBusy) throw new Error(t('正在登录，请稍候。', 'Signing in, please wait.'))
    tripbuddyLoginBusy = true
    try {
      await tripbuddyPerformLogin(input.username.trim(), input.password)
      tripbuddyLoggedIn = true
      // Mirror onboarding-complete: continue the gated chain and hand over to the main window.
      if (runtime.recoveryMode) { openControls('recovery'); return }
      if (onboarding) { openControls('onboarding'); return }
      shellWindow?.hide()
      // Gates are read when the Host composes, for the account that just signed in: a
      // plugin that is installed on this machine but not served by the cloud is composed
      // for administrators only, so it has to be shut before anyone else's Host starts.
      tripbuddyEnsureReleaseGates()
      if (!tripbuddyHostStarted) {
        tripbuddyHostStarted = true
        // Conversations go to this account's directory; what earlier versions kept in the
        // shared roots is handed over while no Host holds it open.
        tripbuddyEnsureAccountDataRoots()
        tripbuddyClaimLegacyData()
        // The first sign-in is the moment the Host starts, and it installs the built-in
        // plugins first: opening the window before that leaves the shell booting against a
        // Host that answers "Next Host is unavailable", and the renderer's short retry
        // budget runs out before the Host is up. Wait for it instead.
        runtime.busy = true; native.refresh()
        try {
          await tripbuddyApplyPluginSecrets(tripbuddyToken ?? '').catch(() => {})
          await tripbuddyApplyRelayKey(tripbuddyToken ?? '').catch(() => {})
          tripbuddyEnsureModelRoute(await tripbuddyRelayModels())
          await builtinPluginsReady()
          await runtime.start()
        } catch (error) { runtime.diagnostics.append(String(error), 'error') }
        finally { runtime.busy = false; native.refresh() }
      }
      else {
        // The host composed under the previous session's grants env (TRIPBUDDY_ENABLE_*
        // is read at composition time). Re-login restarts it so a grants change takes
        // effect without an app restart — same mechanism as profile feature changes.
        runtime.busy = true; native.refresh()
        try { await runtime.restart() } catch (error) { runtime.diagnostics.append(String(error), 'error') }
        finally { runtime.busy = false; native.refresh() }
      }
      // A live main window still carries the previous session's token: reload it with the fresh one.
      if (mainWindow && !mainWindow.isDestroyed()) void loadMainDocument(mainWindow, 'reload').catch(() => {})
      openMain()
      shellWindow?.close()
    } finally { tripbuddyLoginBusy = false }
    return
  }
  if (type === 'trip-logout') {
    // Revoke server-side first (so the refresh token cannot mint a new session), then
    // wipe the local copy. Fire-and-forget: signing out must never hang on network.
    const stored = tripbuddyReadSession()
    if (tripbuddyToken !== undefined || stored?.refreshToken !== undefined) {
      void fetch(`${TRIPBUDDY_AUTH_BASE}/api/logout`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(tripbuddyToken === undefined ? {} : { authorization: `Bearer ${tripbuddyToken}` }),
        },
        body: JSON.stringify({ refreshToken: stored?.refreshToken ?? '' }),
        signal: AbortSignal.timeout(5_000),
      }).catch(() => {})
    }
    tripbuddyClearSession()
    tripbuddyLoggedIn = false
    tripbuddyToken = undefined
    delete process.env.TRIPBUDDY_TOKEN
    tripbuddyForgetRelayKey()
    try { rmSync(TRIPBUDDY_CAPABILITY_STATE_FILE, { force: true }) } catch { /* best-effort: the brief goes quiet */ }
    tripbuddyEnvGrants = {}
    tripbuddyAccountDirectory = undefined
    tripbuddyApplyRoleEnv()
    runtime.diagnostics.append('Travel auth: user signed out', 'info')
    // The host stays alive for a fast next-login; that login restarts it whenever a
    // session existed before, so the role env is always re-composed on entry.
    mainWindow?.hide()
    openControls('login')
    return
  }
  if (type === 'trip-refresh-grants') {
    // The app center changed what this account may use (installed, deleted, or the admin
    // changed the role). Re-verify so the capability brief the Host renders names the new
    // truth on the next turn, without a restart: the section body is a provider that reads
    // the state file on every assembly.
    await tripbuddyVerifyStoredSession()
    return
  }
  if (type === 'trip-relaunch') {
    // App center: an installed plugin is granted but this Host was composed before the
    // grant, so its gate is still shut. The click itself is the confirmation; go through
    // the normal quit path (not app.exit) so the Host shuts down and the next launch
    // recomposes the Profile with the current grants.
    relaunch = relaunchArguments(process.argv.slice(1), false, false)
    runtime.diagnostics.append('TripBuddy: relaunch requested from the app center', 'info')
    app.quit()
    return
  }
  if (type === 'quit') { app.quit(); return }
  if (['check-updates', 'download-update', 'install-update'].includes(type)) {
    if (!['darwin', 'win32', 'linux'].includes(process.platform) || quitting || runtime.busy) return
    if (type === 'check-updates') {
      void updates.check().then(async () => {
        if (source !== 'native' || quitting) return
        const snapshot = updates.snapshot()
        if (snapshot.phase === 'available' && (snapshot.installable || process.platform === 'linux')) await promptAvailableUpdate()
        // A plain "up to date" result is not a decision, but the material outcome is worth a card:
        // the menu entry keeps saying "check for updates" so it can always be clicked again.
        else await tripbuddyNotice({ title: updateCheckSummary(snapshot, windowsLanguage), body: `当前版本：${version}` })
      }).catch(error => runtime.diagnostics.append(String(error), 'warn'))
    } else if (type === 'download-update') {
      if (process.platform === 'linux') openUpdateDownload(updates.snapshot().version)
      else void updates.download()
    } else {
      if (updates.snapshot().phase !== 'ready') return
      void updates.install()
    }
    return
  }
  if (runtime.busy || quitting) throw new Error(t('另一项操作正在进行，请稍候。', 'Another operation is in progress.'))
  runtime.busy = true; native.refresh()
  try {
    if (type === 'onboarding-complete' || type === 'onboarding-skip') {
      if (!onboarding || runtime.safeMode || runtime.recoveryMode || input.profile !== runtime.selected) throw new Error('Onboarding is unavailable for this Profile')
      if (type === 'onboarding-complete' && ((input.browserAccess !== undefined && typeof input.browserAccess !== 'boolean')
        || (input.networkExposure !== undefined && input.networkExposure !== 'loopback' && input.networkExposure !== 'lan'))) throw new Error('Invalid setup choices')
      // The Host has not loaded this Profile yet. Commit choices before starting it.
      runtime.profiles.finishOnboarding(runtime.selected, type === 'onboarding-complete'
        ? { features: input.features, computerUse: input.computerUse } : undefined)
      if (type === 'onboarding-complete' && typeof input.browserAccess === 'boolean') {
        runtime.writePreferences({
          ...runtime.preferences,
          browserAccess: input.browserAccess,
          networkExposure: input.browserAccess ? (input.networkExposure ?? runtime.preferences.networkExposure) : 'loopback',
        })
      }
      onboarding = false
      shellWindow?.hide()
      void runtime.start().catch(() => {})
      openMain()
      shellWindow?.close()
      return
    }
    if (type === 'restart-onboarding') {
      if (runtime.safeMode || runtime.recoveryMode) throw new Error('Onboarding is unavailable in safe or recovery mode')
      if (onboarding) { openControls('onboarding'); return }
      if (!await confirmed(t('重新打开设置向导？', 'Reopen the setup wizard?'),
        t('应用将重启，并带入当前 Profile 的设置。正在运行的任务会中断。', 'The app will restart with your current Profile settings selected. Running tasks will be interrupted.'))) return
      relaunch = relaunchArguments(process.argv.slice(1), false, false, true)
      app.quit()
      return
    }
    if (type === 'restart-app' || type === 'restart-recovery') {
      if (!await confirmed(type === 'restart-recovery'
        ? t('重启应用并进入恢复模式？', 'Restart the application in recovery mode?')
        : t('现在重启 TripBuddy？', 'Restart TripBuddy now?'), type === 'restart-recovery'
        ? t('应用将先打开恢复助手，暂不加载当前 Profile 和插件。正在运行的任务会中断。', 'The recovery assistant will open before loading the current Profile and plugins. Running tasks will be interrupted.')
        : undefined)) return
      relaunch = relaunchArguments(process.argv.slice(1), type === 'restart-recovery', runtime.safeMode)
      app.quit()
      return
    }
    if (type === 'create') { runtime.profiles.create(profileName(input.name)); return }
    if (type === 'delete') {
      const name = profileName(input.name)
      if (name === runtime.selected || name === DEFAULT_PROFILE) throw new Error(t('不能移除当前或默认 Profile。', 'Cannot remove the active or default Profile.'))
      if (await confirmed(t(`移除 Profile「${name}」？`, `Remove Profile “${name}”?`), t('其文件将移入恢复备份目录。共享的会话和设置会保留。', 'Its files move to recovery backups. Shared sessions and settings are retained.'))) runtime.recovery.removeProfile(name, runtime.selected)
      return
    }
    if (type === 'reload') {
      if (runtime.recoveryMode || onboarding) { openMain(); return }
      await reloadMain(); return
    }
    if (type === 'devtools') { openMain(); (runtime.recoveryMode || onboarding ? shellWindow : mainWindow)!.webContents.toggleDevTools(); return }
    if (type === 'recovery-action') {
      await recoveryAction(input)
      return
    }
    if (type === 'terminal') {
      await prepareHostEnvironment()
      const target = runtime.terminalTarget(source === 'shell')
      openDesktopTerminal({ platform: process.platform, appExecutable: process.execPath, dshBootstrapPath: join(root, 'lib', 'desktop-cli.js'),
        pnpmBinPath: bundledPnpmEntry(NEXT_PACKAGE), electronVersion: process.versions.electron, ...target,
        productVersion: version, stateDir: desktopTerminalStateDirectory(join(target.homeDir, 'electron-user-data'), target.profileName),
        spawn, onLaunchError: error => runtime.report(error) })
      return
    }
    if (type === 'open-home') { await openPath(home); return }
    if (type === 'open-profile') { await openPath(runtime.profiles.directory(runtime.selected)); return }
    if (type === 'open-logs') { runtime.diagnostics.flush(); await openPath(dirname(runtime.diagnostics.file)); return }
    if (type === 'open-backups') { privateDirectory(runtime.recovery.directory); await openPath(runtime.recovery.directory); return }
    if (type === 'change-data-directory' || type === 'backup-data-directory') {
      if (runtime.safeMode || runtime.recoveryMode) throw new Error(t('安全模式和恢复模式下请使用恢复助手。', 'In Safe Mode or recovery mode, use the recovery assistant.'))
      if (type === 'change-data-directory') await changeDataDirectory(false)
      else await backupDataDirectory()
      return
    }
    if (type === 'open-browser' || type === 'open-lan') { await shell.openExternal(runtime.browserLink(type === 'open-lan')); return }
    if (type === 'copy-browser' || type === 'copy-lan') { clipboard.writeText(runtime.browserLink(type === 'copy-lan')); return }
    if (type === 'open-browser-url' || type === 'copy-browser-url') {
      const url = runtime.resolveBrowserLink(input.url)
      if (type === 'copy-browser-url') clipboard.writeText(url)
      else await shell.openExternal(url)
      return
    }
    if (type === 'export-ca' || type === 'diagnostics') {
      const certificate = runtime.lan?.caCertificate
      if (type === 'export-ca' && !certificate) throw new Error('LAN certificate is unavailable')
      const owner = raiseDialogOwner()
      const options = { title: type === 'export-ca' ? t('导出局域网 CA 证书', 'Export LAN CA certificate') : t('导出诊断（分享前请检查内容）', 'Export diagnostics (review before sharing)'),
        defaultPath: type === 'export-ca' ? 'dsh-plugin-desktop-beta-ca.crt' : `dsh-plugin-desktop-beta-diagnostics-${Date.now()}.json`,
        filters: [{ name: type === 'export-ca' ? 'CA certificate' : 'Diagnostics', extensions: [type === 'export-ca' ? 'crt' : 'json'] }] }
      const result = await (owner === undefined ? dialog.showSaveDialog(options) : dialog.showSaveDialog(owner, options))
      if (!result.canceled && result.filePath && !quitting) {
        if (type === 'export-ca') await writeFile(result.filePath, certificate!, { mode: 0o600 })
        else await runtime.diagnostics.exportTo(result.filePath, state())
        if (type === 'diagnostics') diagnosticsFile = result.filePath
      }
      return
    }
    if (type === 'preferences') {
      if (runtime.safeMode) throw new Error(t('安全模式使用固定的桌面设置。', 'Safe Mode uses fixed desktop settings.'))
      const preferences = parsePreferences(input.preferences)
      if (portsChanged(runtime.preferences, preferences)) {
        if (!await confirmed(t('应用访问设置并重启 Host？', 'Apply access settings and restart the Host?'), preferences.browserAccess && preferences.networkExposure === 'lan'
          ? t('开启后，同一网络中的设备可通过 HTTPS 访问。登录链接可授予访问权限，请仅与可信设备共享。正在运行的任务会被中断。', 'Devices on your network can connect over HTTPS. Login links grant access; share only with trusted devices. Running tasks will be interrupted.')
          : undefined)) return
        rendererRecovery?.stop()
        await runtime.restart(() => runtime.writePreferences(preferences))
        if (mainWindow) await reloadMain()
      } else {
        if (preferences.browserAccess && preferences.networkExposure === 'lan'
          && (!runtime.preferences.browserAccess || runtime.preferences.networkExposure !== 'lan')
          && !await confirmLanAccess()) return
        await runtime.applyPreferences(preferences)
      }
      for (const window of [mainWindow, shellWindow]) {
        if (window && !window.isDestroyed()) applyWindowMaterial(window, preferences)
      }
      return
    }
    if (!['switch', 'features', 'restart', 'recover', 'safe-mode', 'normal-mode', 'rollback', 'repair-global'].includes(String(type))) throw new Error('Invalid Next command')
    const next = type === 'switch' ? profileName(input.name) : runtime.selected
    if (type === 'switch' && next === runtime.selected && !runtime.safeMode && !runtime.recoveryMode && runtime.backend.state.phase === 'ready') return
    if (type === 'switch' && !runtime.profiles.selectable(next)) throw new Error('Profile is unavailable for Desktop Next')
    const features = type === 'features' ? parseFeatures(input.features) : undefined
    if (type === 'rollback' && !runtime.recovery.latest(next)) throw new Error(t('尚无成功启动的配置备份。', 'No successful-start configuration is available.'))
    const messages: Record<string, string> = {
      switch: t(`切换到 Profile「${next}」并重启应用？`, `Switch to Profile “${next}” and restart the application?`),
      recover: t('备份并修复当前 Profile？只保留内置插件，其他插件（包括官方可选插件）、远控和市场都会停用，Profile 补丁中的设置会恢复默认。完成后应用将重启并打开设置向导。', 'Back up and repair this Profile? Only built-in plugins stay enabled: other plugins, official optional ones included, remote control and Market are turned off, and settings in the Profile patch return to their defaults. The app then restarts and opens the setup wizard.'),
      'repair-global': t('备份并停用全局补丁？这会影响所有 Next Profile。', 'Back up and disable the global patch? This affects every Next Profile.'),
      rollback: t('恢复最近成功启动的 Profile 配置？当前配置会先备份。', 'Restore the last successful-start Profile configuration? The current configuration will be backed up first.'),
      'safe-mode': t('在独立的临时环境中进入安全模式？原有数据和配置会保留。', 'Enter safe mode in a separate temporary environment? Existing data and configuration are preserved.'),
      'normal-mode': t('退出安全模式并重启原 Profile？', 'Exit Safe Mode and restart the original Profile?'),
    }
    if (!await confirmed(messages[String(type)] ?? t('重启工作环境以应用更改？', 'Restart the environment to apply this change?'))) return
    if (type === 'switch') {
      runtime.profiles.select(next)
      relaunch = relaunchArguments(process.argv.slice(1), false, false)
      app.quit()
      return
    }
    if (type === 'safe-mode' || type === 'normal-mode') {
      // Like Beta, mode changes cross an application relaunch boundary. The
      // existing quit owner hides windows and confirms Host exit before relaunch.
      if (type === 'safe-mode' && runtime.safeMode) return
      rendererRecovery?.stop()
      await recoveryStopping
      await runtime.backend.stop()
      relaunch = relaunchArguments(process.argv.slice(1), false, type === 'safe-mode')
      app.quit()
      return
    }
    // Recovery actions can always bypass first-run setup to repair or inspect a Profile.
    rendererRecovery?.stop()
    onboarding = false
    await recoveryStopping
    if (type === 'recover') {
      // Repair resets what Desktop setup chose, so the relaunched app runs setup before its Host starts;
      // the official onboarding follows, as its saved progress was in the Profile patch.
      await runtime.backend.stop()
      const backup = await runtime.profiles.recover(next)
      runtime.diagnostics.append(`Repaired Profile ${next}; its previous configuration is in ${backup}`)
      await announceRepair(backup)
      relaunch = relaunchArguments(process.argv.slice(1), false, false)
      app.quit()
      return
    }
    const change = async (): Promise<void> => {
      if (type === 'rollback') await restoreCheckpoint()
      if (type === 'repair-global') runtime.recovery.repairGlobalPatch()
      if (features) runtime.profiles.setFeatures(next, features)
    }
    if (runtime.safeMode) {
      await runtime.backend.stop()
      await change()
      relaunch = relaunchArguments(process.argv.slice(1), false, type === 'restart')
      app.quit()
      return
    }
    await runtime.restart(change)
    await reloadMain()
    if (!runtime.safeMode && mainWindow) shellWindow?.close()
  } catch (error) {
    // A refused directory or a full disk is shown where the user acted; it is not a Host failure.
    if (['recovery-action', 'change-data-directory', 'backup-data-directory'].includes(type) || onboarding && (type === 'onboarding-complete' || type === 'onboarding-skip')) runtime.diagnostics.append(String(error), 'error')
    else runtime.report(error)
    throw error
  } finally { runtime.busy = false; native.refresh() }
}

async function restoreCheckpoint(id?: string): Promise<void> {
  await runtime.recovery.restore(runtime.selected, id)
  // A checkpoint holds configuration only, so the restored manifest deliberately disagrees with the
  // lockfile until this install reconciles them. pnpm refuses that reconciliation whenever it treats
  // the environment as CI, which would make recovery fail exactly where it is needed.
  try { await runRecoveryPlugin(['install', '--no-frozen-lockfile']) } catch (error) {
    throw new Error(t('配置已恢复，但插件依赖安装失败。请检查以下错误并重试恢复：', 'Configuration was restored, but plugin dependencies could not be installed. Check the error and retry recovery:') + '\n' + String(error))
  }
  recoveryNotice = { tone: 'success', title: t('检查点已恢复', 'Checkpoint restored'),
    body: runtime.safeMode
      ? t('配置和所需插件依赖已恢复。请点击“退出安全模式并重启”使恢复生效。', 'Configuration and required plugin dependencies have been restored. Choose “Exit Safe Mode and Restart” to apply them.')
      : t('配置和所需插件依赖已恢复。请点击“重启应用”使恢复生效。', 'Configuration and required plugin dependencies have been restored. Choose “Restart App” to apply them.') }
  runtime.diagnostics.append(`Recovered checkpoint ${id} for ${runtime.selected}`)
}

/** Reconcile dependencies through the same official CLI for recovery install and removal. */
async function runRecoveryPlugin(args: readonly string[]): Promise<void> {
  await prepareHostEnvironment()
  const directory = runtime.profiles.directory(runtime.selected)
  const runner = recoveryRunner = createPackageRunner({ command: process.execPath, args: [], env: { ELECTRON_RUN_AS_NODE: '1' } }, directory)
  let output = ''
  try {
    const operation = runner.runPlugin(args, directory, AbortSignal.timeout(120_000))
    const append = (chunk: unknown): void => {
      output = (output + String(chunk)).slice(-16_384)
      runtime.diagnostics.hostChunk(String(chunk))
    }
    operation.stdout.on('data', append)
    operation.stderr.on('data', append)
    const result = await operation.done
    if (result.exitCode !== 0) throw new Error(maskSecrets(`Plugin ${args[0]} failed (exit ${result.exitCode}): ${output}`))
  } finally { await runner.dispose(); if (recoveryRunner === runner) recoveryRunner = undefined }
}

async function recoveryAction(input: Record<string, unknown>): Promise<void> {
  if (!runtime.recoveryMode && !runtime.safeMode) throw new Error('Open recovery before changing its configuration')
  const action = input.action
  recoveryNotice = undefined
  if (action === 'restart') {
    if (!await confirmed(runtime.safeMode ? t('退出安全模式并重启？', 'Exit Safe Mode and restart?') : t('现在重启 TripBuddy？', 'Restart TripBuddy now?'),
      runtime.safeMode
        ? t('应用将返回原 Profile，并移除临时环境。临时数据不会保留，正在运行的任务会中断。', 'The app will return to the original Profile and remove the temporary environment. Temporary data will not be kept, and running tasks will be interrupted.')
        : t('应用将退出恢复助手，重新启动原 Profile。', 'The app will leave the recovery assistant and restart the original Profile.'))) return
    relaunch = relaunchArguments(process.argv.slice(1), false, false)
    app.quit()
    return
  }
  const directory = runtime.profiles.directory(runtime.selected)
  const files: Record<string, string> = {
    'open-settings-document': join(home, 'settings.yaml'),
    'open-profile-patch': join(directory, 'cordis.patch.yml'),
    'open-profile-manifest': join(directory, 'package.json'),
  }
  if (typeof action !== 'string') throw new Error('Invalid recovery action')
  if (Object.hasOwn(files, action)) { await openPath(files[action]!); return }
  if (action === 'show-diagnostics') {
    if (!diagnosticsFile) throw new Error('No exported diagnostics')
    shell.showItemInFolder(diagnosticsFile); return
  }
  if (action === 'show-failure-report') {
    const file = await runtime.failureReportFile()
    if (file === undefined) throw new Error(t('诊断报告未能保存，请改为导出诊断信息。', 'The diagnostic report could not be saved. Export diagnostics instead.'))
    try { await access(file) } catch { throw new Error(t(`找不到诊断报告：${file}`, `The diagnostic report is no longer available: ${file}`)) }
    shell.showItemInFolder(file); return
  }
  if (action === 'open-checkpoint' || action === 'preview-checkpoint') {
    const checkpoint = typeof input.id === 'string' ? runtime.recovery.find(runtime.selected, input.id) : undefined
    if (!checkpoint) throw new Error('Recovery checkpoint is no longer available')
    if (action === 'open-checkpoint') { await openPath(checkpoint.directory); return }
    const undo = runtime.recovery.repairBackup(runtime.selected)?.id === checkpoint.id
    if (!await confirmed(undo ? t('撤销修复，恢复修复前的配置？', 'Undo the repair and restore the previous configuration?') : t('还原所选配置备份？', 'Restore the selected configuration backup?'),
      undo ? t(`修复时间：${checkpoint.created}。当前配置会先备份，然后恢复修复前的配置并安装所需插件依赖；导致故障的插件可能随之恢复。共享数据不会回滚。`, `Repaired: ${checkpoint.created}. Current configuration will be backed up, then the configuration from before the repair and its required plugin dependencies will be restored; a plugin that caused the failure may return with it. Shared data is not rolled back.`)
        : t(`备份时间：${checkpoint.created}。当前配置会先备份，然后恢复配置并安装所需插件依赖。共享数据不会回滚。`, `Saved: ${checkpoint.created}. Current configuration will be backed up, then the saved configuration and required plugin dependencies will be restored. Shared data is not rolled back.`))) return
    await recoveryStopping
    if (!runtime.safeMode) await runtime.backend.stop()
    await restoreCheckpoint(checkpoint.id)
    return
  }
  if (action === 'preview-disable' || action === 'preview-enable') {
    const enable = action === 'preview-enable'
    const bundle = runtime.recovery.bundles(runtime.selected).find(item => item.bundleId === input.id)
    if (!bundle || bundle.toggle !== (enable ? 'enable' : 'disable')
      || !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u.test(bundle.packageName)) throw new Error('This plugin cannot be changed')
    await recoveryStopping
    if (!runtime.safeMode) await runtime.backend.stop()
    await runtime.recovery.setBundleSelected(runtime.selected, bundle.packageName, enable)
    recoveryNotice = { tone: 'success', title: bundle.packageName, body: enable
      ? t('插件已重新启用。请点击“重启应用”使其生效。', 'The plugin is enabled again. Choose “Restart App” to apply it.')
      : t('插件已禁用，安装内容仍然保留。请点击“重启应用”使其生效。', 'The plugin is disabled and still installed. Choose “Restart App” to apply it.') }
    runtime.diagnostics.append(`${enable ? 'Enabled' : 'Disabled'} bundle for ${runtime.selected}`)
    return
  }
  if (action === 'preview-uninstall') {
    const bundle = runtime.recovery.bundles(runtime.selected).find(item => item.bundleId === input.id)
    if (!bundle || bundle.action !== 'uninstall' || !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u.test(bundle.packageName)) throw new Error('This bundle cannot be uninstalled')
    if (!await confirmed(t(`卸载插件「${bundle.packageName}」？`, `Uninstall “${bundle.packageName}”?`),
      t('先备份当前 Profile 配置，然后卸载所选插件。', 'Back up the Profile configuration, then uninstall the selected plugin.'))) return
    await recoveryStopping
    if (!runtime.safeMode) await runtime.backend.stop()
    runtime.recovery.backup(runtime.selected, 'before-plugin-uninstall')
    await runRecoveryPlugin(['remove', bundle.packageName])
    return
  }
  if (action === 'begin-change-data-directory' || action === 'restore-default-data-directory') {
    await changeDataDirectory(action === 'restore-default-data-directory')
    return
  }
  if (action === 'factory-reset') {
    if (!await confirmed(t('重置当前数据目录并重启？', 'Reset the current data directory and restart?'),
      t('Profile、会话、设置和凭据将移入 recovery 备份目录，应用将重新初始化。', 'Profiles, sessions, settings and credentials will move to a recovery backup. The app will initialize again.'))) return
    await recoveryStopping
    await runtime.backend.stop()
    runtime.diagnostics.flush()
    runtime.recovery.factoryReset()
    relaunch = relaunchArguments(process.argv.slice(1), false, false)
    app.quit(); return
  }
  throw new Error('Unknown recovery action')
}

/**
 * Replace this process with the packaged CLI on this launch's data directory and selected Profile.
 * An unreadable data directory choice sends the desktop into recovery, so no command runs on the fallback.
 */
function execDshCommand(args: readonly string[]): never {
  if (dataLocation.error) {
    console.error(`dsh-plugin-desktop-beta: the data directory choice cannot be read; open TripBuddy to repair it: ${dataLocation.error}`)
    return process.exit(1)
  }
  let profile: string | undefined
  try { profile = new NextProfiles(home).active } catch (error) {
    console.error(`dsh-plugin-desktop-beta: the selected Profile cannot be read; name one with --profile: ${String(error)}`)
  }
  const command = dshCommandInvocation({ executable: process.execPath, root, args, home, profile, environment: process.env })
  return process.execve!(command.file, command.args, command.env)
}

function rememberLaunchDirectory(directory: string): void {
  try { rememberDataDirectory(locationRoot, directory) } catch (error) { runtime.diagnostics.append(`Data directory record: ${String(error)}`, 'warn') }
}

/**
 * Ask before a launch sets up another data directory than the last one used. An in-app relaunch
 * inherits the environment of the process that started it, and a removed choice falls back to the
 * variable or the default, so either could otherwise start over in a new directory silently.
 * @returns false when this process ends to reopen the last directory or to quit.
 */
async function confirmDataDirectory(): Promise<boolean> {
  // An explicit DSH_DESKTOP_NEXT_HOME is operator intent, not a silent switch: never confirm,
  // and never touch the shared last-launch record, so side-by-side homes cannot fight over it.
  if (environmentHome !== undefined) return true
  if (safeModeRequested || dataLocation.error) return true
  const change = dataDirectoryChange(locationRoot, home, environmentHome)
  if (change === undefined) { rememberLaunchDirectory(home); return true }
  const { previous, reachable } = change
  const source = { desktop: t('应用内选择', 'chosen in the app'), environment: DATA_DIRECTORY_VARIABLE, default: t('默认目录', 'default') }[dataSource]
  // No window exists yet; a relaunched macOS app is not activated on its own.
  if (process.platform === 'darwin') app.focus({ steal: true })
  confirmingDataDirectory = true
  const { response } = await dialog.showMessageBox({ type: 'warning', title: 'TripBuddy', noLink: true,
    message: t('数据目录与上次不同', 'The data directory differs from the last launch'),
    detail: [
      t(`本次：${home}（${source}）`, `This launch: ${home} (${source})`),
      t(`上次：${previous}${reachable ? '' : '（当前无法访问）'}`, `Last launch: ${previous}${reachable ? '' : ' (unavailable now)'}`),
      '',
      t('继续使用本次目录不会移动或删除上次目录中的数据。', 'Continuing does not move or delete data in the last directory.'),
      ...reachable ? [] : [t('上次的目录如在移动硬盘或网络位置上，请先连接，再选择“改用上次的目录”。', 'If the last directory is on a removable or network drive, connect it before choosing “Use the last directory”.')],
      t(`如果刚修改了 ${DATA_DIRECTORY_VARIABLE}：应用内重启会沿用修改前的环境变量，请完全退出后再重新打开。`,
        `If you just changed ${DATA_DIRECTORY_VARIABLE}: an in-app restart keeps the previous environment, so quit completely and open the app again.`),
    ].join('\n'),
    buttons: [t('改用上次的目录', 'Use the last directory'), t('继续使用本次目录', 'Continue with this directory'), t('退出', 'Quit')], defaultId: 0, cancelId: 2 })
    .finally(() => { confirmingDataDirectory = false })
  if (response === 1) { rememberLaunchDirectory(home); return true }
  if (response === 0) {
    // An in-app choice no longer depends on the inherited environment.
    atomicJson(locationFile, { home: previous })
    rememberLaunchDirectory(previous)
    relaunchApp(app, process.argv.slice(1))
  }
  runtime.diagnostics.end(true)
  app.exit(0)
  return false
}

/** Choose another data directory, or forget the in-app choice, for the next launch. No data moves. */
async function changeDataDirectory(restoreDefault: boolean): Promise<void> {
  let target = dataLocation.fallback
  if (!restoreDefault) {
    const owner = raiseDialogOwner()
    const options: OpenDialogOptions = { properties: ['openDirectory', 'createDirectory'] }
    const selected = await pickOutsideProgramDirectory(async () => {
      const choice = await (owner === undefined ? dialog.showOpenDialog(options) : dialog.showOpenDialog(owner, options))
      return choice.canceled ? undefined : choice.filePaths[0]
    }, choice => refusedProgramDirectoryOverlap('data', choice, program), overlap => chooseAgain('data', overlap, owner))
    if (!selected || !isAbsolute(selected)) return
    target = selected
  }
  const destination = validateDataDirectory(target, home, dataLocation.fallback)
  // A broken choice is replaced through a restart, which also leaves recovery.
  if (sameDirectory(destination, home) && !dataLocation.error) {
    // The directory stays; restoring the default only forgets how it was chosen.
    if (restoreDefault && dataSource === 'desktop') { rmSync(locationFile, { force: true }); dataSource = environmentHome ? 'environment' : 'default' }
    return
  }
  if (!await confirmed(t('切换数据目录并重启？', 'Change data directory and restart?'),
    t(`新目录：${destination}。原目录的数据会保留，不会自动迁移。`, `New directory: ${destination}. Existing data remains in its original directory and is not moved.`))) return
  // Forgetting the choice lets DSH_DESKTOP_NEXT_HOME or the default apply again.
  if (restoreDefault) rmSync(locationFile, { force: true })
  else atomicJson(locationFile, { home: destination })
  rememberLaunchDirectory(destination)
  relaunch = relaunchArguments(process.argv.slice(1), false, false)
  app.quit()
}

/** Copy the data directory while the Host is stopped; the Host starts again even when copying fails. */
async function backupDataDirectory(): Promise<void> {
  const owner = raiseDialogOwner()
  const options: OpenDialogOptions = { title: t('选择备份保存位置', 'Choose where to save the backup'), properties: ['openDirectory', 'createDirectory'] }
  const choice = await (owner === undefined ? dialog.showOpenDialog(options) : dialog.showOpenDialog(owner, options))
  const parent = choice.canceled ? undefined : choice.filePaths[0]
  if (!parent || !isAbsolute(parent)) return
  const destination = join(parent, backupDirectoryName(home))
  try { assertBackupLocation(home, destination) } catch { throw new Error(t('请选择当前数据目录以外的位置。', 'Choose a location outside the current data directory.')) }
  if (!await confirmed(t('备份当前数据目录？', 'Back up the current data directory?'),
    t(`备份位置：${destination}\n复制期间工作环境会暂停，正在运行的任务会中断，完成后自动恢复。electron-user-data 中的窗口和浏览器缓存不会备份。`,
      `Backup location: ${destination}\nThe environment pauses while copying, interrupting running tasks, and resumes afterwards. Window and browser caches in electron-user-data are not included.`))) return
  rendererRecovery?.stop()
  await recoveryStopping
  let failure: Error | undefined
  // The taskbar or Dock shows the copy is running while the Host, and with it the window content, is down.
  const progress = (value: number): void => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setProgressBar(value) }
  progress(2)
  try {
    await runtime.restart(async () => {
      try { await copyDataDirectory(home, destination) } catch (error) { failure = error instanceof Error ? error : new Error(String(error)) }
    })
  } finally { progress(-1) }
  await reloadMain()
  if (failure) throw new Error(t('备份未完成：', 'Backup failed: ') + failure.message)
  runtime.diagnostics.append(`Backed up the data directory to ${destination}`)
  const done = raiseDialogOwner()
  const notice = { type: 'info' as const, title: 'TripBuddy', message: t('数据目录已备份', 'Data directory backed up'), detail: destination,
    buttons: [t('在文件夹中显示', 'Show in folder'), t('完成', 'Done')], defaultId: 1, cancelId: 1, noLink: true }
  void (done === undefined ? dialog.showMessageBox(notice) : dialog.showMessageBox(done, notice))
    .then(result => { if (result.response === 0) shell.showItemInFolder(destination) })
    .catch(error => runtime.diagnostics.append(String(error), 'warn'))
}

/**
 * Finder and Dock launches carry no login-shell exports, so the Host, its terminals and tool subprocesses
 * would run with the minimal system PATH and no locale. Recover the exports the Desktop variants
 * recover, then make sure a UTF-8 locale is set, as Terminal.app does for the shells it opens.
 * Probe the system proxy in parallel: a proxy client's "system proxy" switch sets no environment
 * variable, and only Chromium can evaluate it (PAC/WPAD included). The Host starts only after both,
 * so the startup record carries how long each took.
 */
function prepareHostEnvironment(): Promise<void> {
  return hostEnvironmentReady ??= (async () => {
    const configuration = readSystemProxyConfiguration(process.platform)
    const [shell, proxy, proxyConfiguration] = await Promise.all([
      shellEnvironment ?? readShellEnvironment(),
      timed(probeSystemProxy(session.defaultSession, undefined, configuration)),
      configuration,
    ])
    for (const [name, value] of Object.entries(shell.value.updates)) process.env[name] = value
    const fallbackLocale = ensureUtf8Locale(process.env, process.platform, app.getPreferredSystemLanguages())
    systemProxy = proxy.value
    runtime.diagnostics.record({ source: 'desktop', event: 'shell-environment.resolved', fields: { source: shell.value.source,
      fallbackReason: shell.value.fallbackReason ?? null, recovered: Object.keys(shell.value.updates).join(' ') || null, fallbackLocale: fallbackLocale ?? null,
      shellMs: shell.ms, systemProxyMs: proxy.ms, systemProxyConfiguration: proxyConfiguration } })
  })()
}

function readShellEnvironment(): Promise<Timed<DesktopShellEnvironmentResolution>> {
  return timed(resolveDesktopShellEnvironment({ environment: process.env, home: app.getPath('home'), isPackaged: app.isPackaged, platform: process.platform }))
}

interface Timed<T> { readonly value: T; readonly ms: number }
function timed<T>(operation: Promise<T>): Promise<Timed<T>> {
  const started = performance.now()
  return operation.then(value => ({ value, ms: Math.round(performance.now() - started) }))
}

async function main(): Promise<void> {
  await app.whenReady()
  if (quitting) return
  let inputRevision = 0
  let inputBlocked = false
  desktopShortcuts = installDesktopShortcuts(() => mainWindow, app.getPath('userData'),
    process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux', () => {}, () => {
      const blocked = runtime.recoveryMode || onboarding || onboardingSurfaceActive
      if (blocked !== inputBlocked) { inputBlocked = blocked; inputRevision++ }
      return { revision: inputRevision, blocked }
    })
  app.once('will-quit', () => { desktopShortcuts?.dispose() })
  if (process.platform === 'darwin' && !app.isPackaged) app.dock?.setIcon(join(root, 'build', 'app-icon-mac.png'))
  // Recovery can open without a Host; Chromium's app locale may differ from the OS language.
  windowsLanguage = preferredDesktopLocale([...app.getPreferredSystemLanguages(), app.getLocale()])
  // Before any Profile is read or set up in a directory this launch may give up.
  if (!await confirmDataDirectory()) return
  protocol.handle('dsh-app', async request => {
    const url = new URL(request.url)
    if (url.hostname === 'shell') {
      const response = await serveWebDocument(request, join(root, 'lib/native-ui'), false)
      response.headers.set('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-src 'none'; base-uri 'none'")
      return response
    }
    if (url.hostname !== 'app') return new Response(null, { status: 404 })
    if (url.pathname === '/' || url.pathname === '/index.html' || url.pathname.startsWith('/assets/')
      || ['/favicon.svg', '/manifest.webmanifest'].includes(url.pathname)) return serveWebDocument(request, webRoot)
    const auth = runtime.auth
    if (!runtime.backend.host || !auth) return new Response(null, { status: 503 })
    return forwardWebRequest(request, auth.url, auth.cookie, auth.token)
  })
  ipcMain.handle(IPC.boot, async event => {
    assertSender(event, mainWindow, APP_URL)
    const documentId = rendererDocumentId
    await runtime.startup
    if (!runtime.backend.host || !runtime.auth) throw new Error('Next Host is unavailable')
    const injections = await runtime.injections()
    assertSender(event, mainWindow, APP_URL)
    if (documentId !== rendererDocumentId || quitting || runtime.recoveryMode) throw new Error('Next document was superseded')
    rendererRecovery?.booted()
    return { injections, streamBaseUrl: new URL(runtime.auth.url).origin, documentId, profile: runtime.selected }
  })
  ipcMain.handle(IPC.rendererStatus, (event, documentId: unknown, status: unknown) => {
    assertSender(event, mainWindow, APP_URL)
    if (!isDesktopRendererStatus(status)) throw new Error('Invalid renderer status')
    if (documentId !== rendererDocumentId || !documentId) return
    rendererRecovery?.report(status)
  })
  ipcMain.handle(IPC.failed, (event, message: unknown, documentId: unknown) => {
    assertSender(event, mainWindow, APP_URL)
    if (typeof message !== 'string') throw new Error('Invalid boot error')
    if (documentId !== undefined && documentId !== rendererDocumentId) return
    failRenderer(mainWindow!, new Error(message.slice(0, 4096)))
  })
  ipcMain.handle(IPC.state, event => { assertDesktopSender(event); return state() })
  ipcMain.handle('dsh-desktop:setup-onboarding', async (event, request: unknown) => {
    assertSender(event, mainWindow, APP_URL)
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('Invalid setup request')
    const value = request as { action?: unknown; profile?: unknown; selection?: unknown; active?: unknown }
    if (value.action === 'active') {
      if (typeof value.active !== 'boolean') throw new Error('Invalid onboarding state')
      onboardingSurfaceActive = value.active
      return
    }
    if (value.action === 'read') {
      if (runtime.safeMode || runtime.recoveryMode) return null
      const features = runtime.profiles.features(runtime.selected)
      return { required: onboarding, edition: 'next', profile: runtime.selected,
        accountPending: !onboarding && runtime.profiles.accountSetupPending(runtime.selected),
        computerUse: runtime.profiles.computerUseEnabled(runtime.selected),
        ...(features.officialMarket ? { officialMarket: true } : {}),
        input: { appVersion: version, profileName: runtime.selected, platform: process.platform,
          mode: 'compatibility', macosMaterial: 'off', windowsMaterial: 'off',
          openBrowser: runtime.preferences.browserAccess,
          networkExposure: runtime.preferences.browserAccess ? runtime.preferences.networkExposure : 'loopback',
          market: features.market ? 'community-market' : features.dshMarket ? 'dsh-market' : features.officialMarket ? 'official-market' : 'disabled', aaEnabled: features.remoteControl,
          notifications: { enabled: true, notifyOnTurnCompletion: true, notifyOnTurnFailure: true, notifyOnJobCompletion: false, notifyOnJobFailure: false, notifyOnScheduleCompletion: true, notifyOnScheduleFailure: true } } }
    }
    if (value.action === 'dismiss-account') {
      if (onboarding || value.profile !== runtime.selected || runtime.safeMode || runtime.recoveryMode) throw new Error('Account setup is unavailable')
      runtime.profiles.dismissAccountSetup(runtime.selected)
      return
    }
    throw new Error('Setup is unavailable')
  })
  ipcMain.handle(IPC.settingsTake, event => {
    assertSender(event, mainWindow, APP_URL)
    const page = pendingSettings
    pendingSettings = undefined
    return page
  })
  ipcMain.handle(IPC.browserLinks, event => { assertDesktopSender(event); return runtime.browserLinks() })
  ipcMain.handle(IPC.browserAcquire, (event, workspace: unknown) => {
    assertSender(event, mainWindow, APP_URL)
    if (quitting) throw new Error('Desktop browser is unavailable')
    return browserGuests.acquire(event.sender, workspace)
  })
  ipcMain.handle(IPC.browserRelease, (event, lease: unknown) => {
    assertSender(event, mainWindow, APP_URL)
    return browserGuests.release(event.sender, lease)
  })
  // The Platform page's own preload asks for its credentials synchronously; bootstrap answers only that view's main frame.
  ipcMain.on(PLATFORM_IPC.bootstrap, (event) => {
    try { event.returnValue = platformView.bootstrap(event) } catch { event.returnValue = null }
  })
  ipcMain.handle(PLATFORM_IPC.open, (event, page: unknown, bounds: unknown) => {
    assertSender(event, mainWindow, APP_URL)
    if (page !== 'usage' && page !== 'top-up') throw new Error('Invalid Platform page')
    return platformView.open(mainWindow!, page, platformBounds(bounds))
  })
  ipcMain.handle(PLATFORM_IPC.bounds, (event, bounds: unknown) => {
    assertSender(event, mainWindow, APP_URL)
    platformView.setBounds(platformBounds(bounds))
  })
  ipcMain.handle(PLATFORM_IPC.close, (event) => { assertSender(event, mainWindow, APP_URL); platformView.close() })
  ipcMain.handle(IPC.permissionQuery, (event, permission: unknown) => { assertDesktopSender(event); return permissions.query(permission) })
  const permissionGesture = async (event: IpcMainInvokeEvent): Promise<void> => {
    assertDesktopSender(event)
    if (!event.sender.isFocused() || !await event.sender.executeJavaScript('navigator.userActivation.isActive')) {
      throw new Error('Desktop permission requests require a focused window and user gesture')
    }
    assertDesktopSender(event)
  }
  ipcMain.handle(IPC.permissionRequest, async (event, permission: unknown) => {
    await permissionGesture(event); return permissions.request(permission)
  })
  ipcMain.handle(IPC.permissionSettings, async (event, permission: unknown) => {
    await permissionGesture(event); await permissions.openSettings(permission)
  })
  installMediaPermissions(session.defaultSession, {
    window: () => mainWindow, language: () => windowsLanguage, warn: error => runtime.diagnostics.append(String(error), 'warn'),
  })
  installAppDownloads(session.defaultSession, {
    window: () => mainWindow, language: () => windowsLanguage, downloads: () => app.getPath('downloads'),
    warn: error => runtime.diagnostics.append(String(error), 'warn'),
    // The same gate as renderer fetches; the marker is supplied here because the download bypassed webRequest.
    forward: async url => {
      const auth = runtime.auth
      if (!runtime.backend.host || !auth) return new Response(null, { status: 503 })
      return forwardWebRequest(new Request(url, { headers: { [NATIVE_ACCESS_HEADER]: auth.token } }), auth.url, auth.cookie, auth.token)
    },
  })
  installFileActions?.({ app, ipcMain, net, session }, (event) => {
    assertSender(event, mainWindow, APP_URL)
    return mainWindow!
  }, () => runtime.auth?.url)
  disposeFileDrag = installDesktopFileDrag?.({ app, ipcMain }, (event) => {
    assertSender(event, mainWindow, APP_URL)
    return mainWindow!
  }, (address, signal) => runtime.dragResource(address, signal))
  ipcMain.handle(IPC.material, event => { assertSender(event, mainWindow, APP_URL); return windowMaterial(runtime.preferences) })
  ipcMain.handle(IPC.command, (event, value: unknown) => { assertDesktopSender(event); return command(value, event.sender === shellWindow?.webContents ? 'shell' : 'app') })
  let picking: Promise<string | null> | undefined
  ipcMain.handle(IPC.directory, event => {
    assertSender(event, mainWindow, APP_URL)
    const window = mainWindow!
    show(window)
    picking ??= pickOutsideProgramDirectory(
      () => dialog.showOpenDialog(window, { properties: ['openDirectory', 'createDirectory'] }).then(result => result.canceled ? undefined : result.filePaths[0]),
      choice => refusedProgramDirectoryOverlap('workspace', choice, program), overlap => chooseAgain('workspace', overlap, window))
      .then(path => path ?? null).finally(() => { picking = undefined })
    return picking
  })
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ['<all_urls>'] }, (details, callback) => {
    const auth = runtime.auth
    const owner = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : undefined
    const requestHeaders = appRequestHeaders(details, owner, auth?.token)
    const target = new URL(details.url)
    if (target.protocol !== 'ws:' || target.hostname !== '127.0.0.1'
      || !auth || details.webContentsId !== owner?.id) return callback({ requestHeaders })
    const host = new URL(auth.url)
    if (target.host !== host.host) return callback({ requestHeaders })
    const headers = Object.fromEntries(Object.entries(requestHeaders).map(([key, value]) => [key.toLowerCase(), value]))
    if (headers.origin !== 'dsh-app://app') return callback({ cancel: true })
    callback({ requestHeaders: { ...headers, origin: host.origin, cookie: auth.cookie, [NATIVE_ACCESS_HEADER]: auth.token, 'sec-fetch-site': 'same-origin' } })
  })
  ipcMain.on(IPC.nativeThemeSet, (event, source: unknown) => {
    try { assertSender(event, mainWindow, APP_URL) } catch { return }
    if (source === 'light' || source === 'dark' || source === 'system') nativeTheme.themeSource = source
  })
  ipcMain.on(IPC.locale, (event, language: unknown) => {
    try { assertSender(event, mainWindow, APP_URL) } catch { return }
    if (typeof language !== 'string' || !/^[a-zA-Z]+(?:-[a-zA-Z0-9]+)*$/u.test(language)) return
    if (!runtime.safeMode) {
      try { nativeLocale.remember(runtime.selected, language) } catch (error) { runtime.diagnostics.append(String(error), 'warn') }
    }
    if (language === windowsLanguage) return
    windowsLanguage = language
    platformView.notifyLocaleChanged()
    native.refresh()
  })
  ipcMain.handle(IPC.localeRead, event => {
    assertSender(event, mainWindow, APP_URL)
    return { languages: [...app.getPreferredSystemLanguages(), app.getLocale()], preference: null }
  })
  nativeTheme.on('updated', () => {
    for (const window of [mainWindow, shellWindow]) {
      if (window && !window.isDestroyed()) applyWindowMaterial(window, runtime.preferences)
    }
  })
  runtime.safeMode = safeModeRequested
  runtime.recoveryMode = process.argv.includes(RECOVERY_ARGUMENT)
  runtime.initialize()
  runtime.memory.start()
  void prepareHostEnvironment()
  if (dataLocation.error && !runtime.safeMode) { runtime.recoveryMode = true; runtime.report(dataLocation.error, 'runtime-bootstrap') }
  if (app.isPackaged) {
    // Packaging sealed the payload with the shell, dsh, platform and architectures it was released for.
    try { verifyPackagedRuntimeIdentity(join(root, DESKTOP_RUNTIME_FILE), { version, dshVersion: readInstalledPackageVersion(root, '@deepseek-ai/dsh'), platform: process.platform, arch: process.arch }) }
    catch (error) { runtime.recoveryMode = true; runtime.report(error, 'runtime-bootstrap') }
  }
  if (!runtime.safeMode && !runtime.recoveryMode) {
    try {
      runtime.profiles.ensure(runtime.selected)
      onboarding = process.argv.includes(ONBOARDING_ARGUMENT) || runtime.profiles.onboardingRequired(runtime.selected)
      if (onboarding) onboardingComputerUse = runtime.profiles.computerUseEnabled(runtime.selected)
    } catch (error) {
      onboarding = false
      runtime.recoveryMode = true
      runtime.report(error, 'profile-composition')
    }
  }
  native.createTray()
  updates.start()
  Menu.setApplicationMenu(process.platform === 'win32' ? null : Menu.buildFromTemplate([
    { label: 'TripBuddy', submenu: native.items('application') }, { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' },
  ]))
  if (process.platform === 'win32') {
    ipcMain.handle(IPC.windowsMenu, (event, name: unknown, x: unknown, y: unknown) => {
      assertSender(event, mainWindow, APP_URL)
      if ((name !== 'application' && name !== 'edit') || typeof x !== 'number' || typeof y !== 'number'
        || !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > 100_000 || y > 100_000) throw new Error('Invalid native menu request')
      const window = mainWindow!
      const messages = resolveDesktopLocale(windowsLanguage).messages
      const editItem = (label: string, keyCode: string, modifiers: Array<'control'>, accelerator?: string): MenuItemConstructorOptions => ({
        label, accelerator, click: () => {
          window.webContents.focus()
          desktopShortcuts!.sendEditingKey(keyCode, modifiers)
        },
      })
      const items: MenuItemConstructorOptions[] = name === 'application' ? native.items('application') : [
        editItem(messages.undo, 'Z', ['control'], 'Ctrl+Z'), editItem(messages.redo, 'Y', ['control'], 'Ctrl+Y'),
        { type: 'separator' }, editItem(messages.cut, 'X', ['control'], 'Ctrl+X'), editItem(messages.copy, 'C', ['control'], 'Ctrl+C'),
        editItem(messages.paste, 'V', ['control'], 'Ctrl+V'), editItem(messages.delete, 'Delete', []),
        { type: 'separator' }, editItem(messages.selectAll, 'A', ['control'], 'Ctrl+A'),
      ]
      const zoom = window.webContents.getZoomFactor()
      return new Promise<void>(resolvePopup => { Menu.buildFromTemplate(items).popup({ window, x: Math.round(x * zoom), y: Math.round(y * zoom), callback: resolvePopup }) })
    })
    ipcMain.on(IPC.windowsAppearance, (event, language: unknown, sidebarFill: unknown, symbolColor: unknown) => {
      try { assertSender(event, mainWindow, APP_URL) } catch { return }
      // Caption paint can run before the official locale service initializes;
      // IPC.locale is the only renderer authority for the application language.
      // The recorded upstream preload still reports its sidebar fill; see WINDOWS_CAPTION_FILL.
      const validColor = (value: unknown): value is string => typeof value === 'string' && /^(?:#[\da-f]{3,8}|rgba?\([\d.,%\s]+\))$/iu.test(value)
      if (validColor(symbolColor)) mainWindow!.setTitleBarOverlay({ color: WINDOWS_CAPTION_FILL, symbolColor })
    })
  }
  // TripBuddy gate: verify a stored cloud session (fail-closed), then run the gated startup chain.
  void tripbuddyVerifyStoredSession().catch(() => {}).then(() => tripbuddyStartupChain())
  // Heartbeat: keeps the sliding window open and repairs an expired token in place.
  setInterval(() => { void tripbuddyKeepAlive().catch(() => {}) }, TRIPBUDDY_KEEPALIVE_MS).unref()
  // The catalog is refreshed on login and on every cold start; the model menu also offers a
  // manual refresh (IPC.modelsRefresh) instead of polling the gateway in the background.
  app.on('activate', openMain)
  app.on('window-all-closed', () => { if (process.platform !== 'darwin' && !native.available && !replacingWindow) app.quit() })
}

app.on('before-quit', event => {
  if (quitting || !ownsInstance) return
  event.preventDefault()
  quitting = true
  rendererRecovery?.stop()
  // Pending evidence lands now; a Host that dies of OOM while stopping is written at once.
  runtime.memory.stop()
  runtime.diagnostics.record({ source: 'electron', event: 'shutdown.start' })
  runtime.diagnostics.flush()
  // Bound the whole shutdown, including cleanup before Host termination starts.
  let finished = false
  const timeout = setTimeout(() => {
    if (finish()) {
      runtime.diagnostics.record({ source: 'electron', event: 'shutdown.timeout', level: 'error', message: 'Shutdown exceeded five seconds', fields: { pending: JSON.stringify(runtime.diagnostics.pendingOperations()) } })
      void completeShutdown(false)
    }
  }, DESKTOP_SHUTDOWN_TIMEOUT_MS)
  timeout.unref()
  function finish(): boolean {
    if (finished) return false
    finished = true
    clearTimeout(timeout)
    return true
  }
  async function completeShutdown(clean: boolean): Promise<void> {
    if (installingUpdate) {
      const installerDone = runtime.diagnostics.operation('electron', 'installer.launch')
      try { await updateInstaller.launch(); installerDone() }
      catch (error) {
        installerDone(error)
        runtime.diagnostics.record({ source: 'electron', event: 'installer.failed', level: 'error', error })
        runtime.diagnostics.end(clean)
        dialog.showErrorBox(t('更新未能安装', 'Update could not be installed'), t('应用将重新打开，请在设置中重试更新。', 'The application will reopen. Retry the update in Settings.'))
        relaunchApp(app, relaunchArguments(process.argv.slice(1), false, false))
        if (clean) app.quit()
        else app.exit(1)
        return
      }
    }
    runtime.diagnostics.end(clean)
    if (!clean) { app.exit(1); return }
    if (relaunch) relaunchApp(app, relaunch)
    app.quit()
  }
  // Capture the main window while it is still visible: hidden windows keep their last state.
  if (mainWindow && !mainWindow.isDestroyed()) persistMainWindowState(mainWindow)
  // Keep disconnection/reconnection chrome out of the quit/relaunch transition.
  for (const window of [mainWindow, shellWindow]) {
    if (window && !window.isDestroyed()) window.hide()
  }
  native.close()
  platformLogin.close()
  const updatesDone = runtime.diagnostics.operation('electron', 'updates.dispose')
  const recoveryDone = runtime.diagnostics.operation('electron', 'recovery.dispose')
  // Clears the Platform page's sign-in before exit or an installer handoff; a failed cleanup is recorded,
  // not a failed shutdown, and the next page open clears that storage again.
  const platformDone = runtime.diagnostics.operation('electron', 'platform.dispose')
  void Promise.all([updates.dispose(installingUpdate).then(() => updatesDone(), error => { updatesDone(error); throw error }), (async () => { try { await recoveryRunner?.dispose(); recoveryDone() } catch (error) { recoveryDone(error); throw error }; await runtime.close() })(),
    platformView.dispose().then(() => platformDone(), error => platformDone(error)),
    // A temporary drag export that cannot be removed is recorded, not a failed shutdown.
    disposeFileDrag?.().catch(error => runtime.diagnostics.append(`File drag cleanup: ${String(error)}`, 'warn'))]).then(async () => {
    if (!finish()) return
    // A staged installer must survive until handoff; the next boot removes it.
    if (safeModeRequested && !installingUpdate) {
      // Windows may still hold Chromium files until process exit; a normal boot
      // retries the same bounded, junction-safe cleanup when those locks are gone.
      try { cleanupDisposableTree(safeElectronData) }
      catch (error) { runtime.diagnostics.append(`Safe Mode desktop state cleanup failed: ${String(error)}`, 'warn'); runtime.diagnostics.flush() }
    }
    await completeShutdown(true)
  }).catch(error => { if (finish()) { runtime.diagnostics.record({ source: 'electron', event: 'shutdown.failed', level: 'error', error }); void completeShutdown(false) } })
})
if (ownsInstance) {
  process.on('uncaughtExceptionMonitor', (error, origin) => {
    runtime.diagnostics.record({ source: 'electron', event: 'uncaught-exception', level: 'error', error, fields: { origin } })
    runtime.memory.settle()
    runtime.diagnostics.end(false)
  })
  // Chromium ends the process once no GPU process can launch, leaving nothing on screen; explain it natively first.
  const reportSandboxLaunchFailure = createSandboxLaunchReporter({
    elevation: windowsElevation,
    context: () => ({ startup: startupElevationState, argv: process.argv, executable: process.execPath,
      language: preferredDesktopLocale([...app.getPreferredSystemLanguages(), app.getLocale()]) }),
    record: (failure, elevation) => runtime.diagnostics.record({ source: 'electron', event: 'sandbox.launch-failed', level: 'error',
      fields: { process: failure.process, code: failure.code, elevated: elevation?.elevated ?? null, elevationType: elevation?.type ?? null } }),
    show: text => { dialog.showMessageBoxSync({ type: 'error', title: text.title, message: text.message, detail: text.detail, buttons: [text.button], defaultId: 0, noLink: true }) },
    exit: () => { runtime.memory.stop(); runtime.diagnostics.end(false); app.exit(1) },
  })
  app.on('child-process-gone', (_event, details) => {
    runtime.diagnostics.record({ source: 'electron', event: 'child-process-gone', level: 'error',
      fields: { type: details.type, reason: details.reason, exitCode: details.exitCode, service: details.serviceName ?? null } })
    // A utility process may end normally, and quitting ends every child; only a crash, kill or failed
    // launch while running is memory evidence.
    if (details.reason !== 'clean-exit' && !quitting) runtime.memory.incident({ process: 'child', type: details.type, reason: details.reason, exitCode: details.exitCode })
    const failure = gpuLaunchFailure(process.platform, details)
    if (failure && !quitting) reportSandboxLaunchFailure(failure)
  })
  app.on('render-process-gone', (_event, contents, details) => {
    const failure = rendererLaunchFailure(process.platform, details)
    if (failure && !quitting && [mainWindow, shellWindow].some(window => window !== undefined && !window.isDestroyed() && window.webContents === contents)) {
      reportSandboxLaunchFailure(failure)
    }
  })
  app.once('will-quit', () => runtime.diagnostics.flush())
  const { elevation, kept, error, win32Code } = startupElevationState
  runtime.diagnostics.begin({ version, platform: process.platform, electron: process.versions.electron ?? '', node: process.version, safeMode: safeModeRequested,
    ...(dshVersion === undefined ? {} : { dsh: dshVersion }),
    ...(elevation === undefined ? {} : { elevated: elevation.elevated, elevationType: elevation.type }),
    ...(process.argv.includes(DE_ELEVATED_ARGUMENT) ? { deElevated: true } : {}) })
  if (kept !== undefined || error !== undefined) {
    runtime.diagnostics.record({ source: 'electron', event: elevation === undefined ? 'elevation.unknown' : 'elevation.kept', level: 'warn',
      ...(error === undefined ? {} : { message: error }), fields: { reason: kept ?? null, win32Code: win32Code ?? null } })
  }
  void main().catch(error => runtime.report(error, 'electron-ready'))
}
