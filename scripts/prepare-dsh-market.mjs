/**
 * Keep the bundled market pinned.
 *
 * `market:prepare` verifies the committed dshmarket version, its desktop patch and
 * the lockfile entries without consulting npm, so a build never depends on whatever
 * upstream published this morning. Retargeting the patch to a newer dshmarket is an
 * explicit, reviewed act: `market:prepare --upgrade`.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const MARKET_WORKSPACES = ['dsh-plugin-desktop', 'dsh-plugin-desktop-beta', 'dsh-desktop-next']
export const MARKET_PATCH = './.yarn/patches/dshmarket-desktop.patch'
export const marketResolution = version => `patch:dshmarket@npm%3A${version}#${MARKET_PATCH}`
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const registry = 'https://registry.npmjs.org/dshmarket/latest'
const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/

export async function latestMarket(fetcher = fetch) {
  const response = await fetcher(registry, { signal: AbortSignal.timeout(20_000), cache: 'no-store' })
  if (!response.ok) throw new Error(`dshmarket latest lookup failed: HTTP ${response.status}`)
  const manifest = await response.json()
  if (manifest.name !== 'dshmarket' || typeof manifest.version !== 'string'
    || !VERSION_PATTERN.test(manifest.version)) {
    throw new Error('npm latest returned an invalid dshmarket identity/version')
  }
  return manifest.version
}

function installedVersion(directory, workspace) {
  try {
    const require = createRequire(join(directory, workspace, 'package.json'))
    return JSON.parse(readFileSync(require.resolve('dshmarket/package.json'), 'utf8')).version
  } catch { return undefined }
}

function lockEntries(directory) {
  const text = readFileSync(join(directory, 'yarn.lock'), 'utf8')
  return [...text.matchAll(/^"(dshmarket@(?:npm|patch):[^"]+)":$/gm)].map(match => match[1])
}

/** The version this repository commits to: exactly one patched resolution, no floating key. */
export function pinnedMarket(directory) {
  const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
  const overrides = Object.entries(manifest.resolutions ?? {})
    .filter(([key]) => key === 'dshmarket' || key.startsWith('dshmarket@'))
  if (overrides.length !== 1) {
    throw new Error(`package.json must pin exactly one dshmarket resolution, found ${overrides.length}`)
  }
  const [key, spec] = overrides[0]
  const match = /^dshmarket@npm:(\S+)$/.exec(key)
  if (!match || !VERSION_PATTERN.test(match[1])) {
    throw new Error(`unexpected dshmarket resolution key ${key}; expected dshmarket@npm:<version>`)
  }
  const version = match[1]
  if (spec !== marketResolution(version)) {
    throw new Error(`dshmarket resolution must carry the desktop patch: expected ${marketResolution(version)}, found ${spec}`)
  }
  if (!existsSync(join(directory, MARKET_PATCH))) throw new Error(`missing desktop market patch ${MARKET_PATCH}`)
  return version
}

/** Verify the pin end to end (manifests, installed copies, lockfile) without writing anything. */
export function verifyMarket(directory) {
  const version = pinnedMarket(directory)
  const problems = []
  for (const workspace of MARKET_WORKSPACES) {
    const manifest = JSON.parse(readFileSync(join(directory, workspace, 'package.json'), 'utf8'))
    const declared = manifest.dependencies?.dshmarket
    if (declared !== version) problems.push(`${workspace} declares dshmarket ${declared ?? '(missing)'}, expected ${version}`)
    const installed = installedVersion(directory, workspace)
    if (installed !== undefined && installed !== version) problems.push(`${workspace} has dshmarket ${installed} installed, expected ${version}`)
  }
  const entries = lockEntries(directory)
  const npmEntry = `"dshmarket@npm:${version}":`
  const patchEntry = `"dshmarket@patch:dshmarket@npm%3A${version}#${MARKET_PATCH}`
  if (!entries.includes(`dshmarket@npm:${version}`)) problems.push(`yarn.lock has no dshmarket@npm:${version} entry`)
  if (!entries.some(entry => entry.startsWith(`dshmarket@patch:dshmarket@npm%3A${version}#${MARKET_PATCH}`))) {
    problems.push(`yarn.lock does not record ${patchEntry}…`)
  }
  const strayVersions = entries
    .map(entry => /dshmarket@(?:npm:|patch:dshmarket@npm%3A)(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(entry)?.[1])
    .filter(entryVersion => entryVersion !== undefined && entryVersion !== version)
  if (strayVersions.length > 0) problems.push(`yarn.lock still references dshmarket ${[...new Set(strayVersions)].join(', ')}`)
  if (problems.length > 0) {
    throw new Error(`dshmarket pin is inconsistent:\n  ${problems.join('\n  ')}\n`
      + 'Run yarn install to restore it, or corepack yarn market:prepare --upgrade to move to npm latest.')
  }
  return version
}

function install(directory) {
  const yarn = process.env.COREPACK_ROOT
    ? join(process.env.COREPACK_ROOT, 'dist', 'yarn.js') : process.env.npm_execpath
  if (!yarn || !/\.[cm]?js$/.test(yarn) || !existsSync(yarn)) {
    throw new Error('Run corepack yarn market:prepare to use the repository Yarn release')
  }
  const result = spawnSync(process.execPath, [yarn, 'install'], {
    cwd: directory, stdio: 'inherit', timeout: 600_000,
    env: { ...process.env, YARN_ENABLE_IMMUTABLE_INSTALLS: 'false' },
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`Market dependency install failed (${result.status})`)
}

export async function prepareMarket(directory, { check = false, upgrade = false, fetcher = fetch, runInstall = install } = {}) {
  if (!upgrade) return verifyMarket(directory)
  // Retarget the desktop patch deliberately. Yarn rejects incompatible hunk contexts,
  // so a version whose sources no longer match the patch can never ship silently.
  const version = await latestMarket(fetcher)
  const paths = ['package.json', ...MARKET_WORKSPACES.map(name => `${name}/package.json`), 'yarn.lock']
  const originals = new Map(paths.map(path => [path, readFileSync(join(directory, path))]))
  const manifests = new Map(paths.filter(path => path.endsWith('.json')).map(path =>
    [path, JSON.parse(originals.get(path).toString())]))
  const rootManifest = manifests.get('package.json')
  const overrides = Object.keys(rootManifest.resolutions ?? {}).filter(key => key === 'dshmarket' || key.startsWith('dshmarket@'))
  try {
    for (const key of overrides) delete rootManifest.resolutions[key]
    rootManifest.resolutions ??= {}
    rootManifest.resolutions[`dshmarket@npm:${version}`] = marketResolution(version)
    for (const workspace of MARKET_WORKSPACES) {
      const manifest = manifests.get(`${workspace}/package.json`)
      if (!manifest.dependencies?.dshmarket) throw new Error(`${workspace} must declare its bundled dshmarket`)
      manifest.dependencies.dshmarket = version
    }
    for (const [path, manifest] of manifests) writeFileSync(join(directory, path), `${JSON.stringify(manifest, null, 2)}\n`)
    runInstall(directory)
    for (const workspace of MARKET_WORKSPACES) {
      if (installedVersion(directory, workspace) !== version) throw new Error(`${workspace} did not install dshmarket ${version}`)
    }
    verifyMarket(directory)
  } catch (error) {
    for (const [path, bytes] of originals) writeFileSync(join(directory, path), bytes)
    throw new Error('Market upgrade failed; manifests and lockfile restored. Rerun yarn install before continuing.', { cause: error })
  }
  return version
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2)
  const unknown = args.filter(arg => !['--check', '--upgrade', '--latest'].includes(arg))
  if (unknown.length > 0) throw new Error(`unknown option ${unknown[0]}; usage: corepack yarn market:prepare [--check] [--latest] [--upgrade]`)
  const check = args.includes('--check')
  const upgrade = args.includes('--upgrade')
  if (check && upgrade) throw new Error('--check cannot be combined with --upgrade')
  const version = await prepareMarket(root, { check, upgrade })
  if (!upgrade) console.log(`dshmarket pin verified: ${version} in Stable, Beta and Next`)
  else console.log(`dshmarket upgraded: ${version} in Stable, Beta and Next`)
  if (args.includes('--latest')) {
    const remote = await latestMarket()
    console.log(remote === version
      ? `npm latest matches the pin: ${remote}`
      : `pinned ${version}; npm latest is ${remote} (run corepack yarn market:prepare --upgrade to retarget the patch)`)
  }
}