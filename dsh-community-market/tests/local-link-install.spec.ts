import { lstat, mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BundleInfo, ChangeResult } from '@deepseek-ai/dsh-plugin-manager'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DSH_1024STORE_ADAPTER_ID, DSH_1024STORE_PROVIDER_ID } from '../src/adapters/dsh-1024store.js'
import type { CatalogSnapshot } from '../src/contracts/index.js'
import { MarketInstallService } from '../src/install/service.js'

/**
 * A plugin installed from a folder (`plugin_manager install_bundle <dir>`) is a `link:` dependency: pnpm puts a
 * junction in the profile's `node_modules` and leaves it there when the dependency is removed. Installing the
 * registry version over that junction empties the developer's folder, so the Market takes the link out first.
 */

const name = 'tb-plugin-local-dev'
const signal = () => new AbortController().signal
const roots: string[] = []

afterEach(async () => {
  const { rm } = await import('node:fs/promises')
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

function installed(): BundleInfo {
  return {
    name,
    official: false,
    availability: 'profile',
    version: '0.1.0',
    enabled: true,
    installed: true,
    optional: false,
    removable: true,
    updatable: false,
    rows: [],
    overrides: [],
  }
}

function applied(stage: ChangeResult['stage'], target: string, extra: Partial<ChangeResult> = {}): ChangeResult {
  return { changed: true, application: 'applied', stage, target, ...extra }
}

/** A profile with the package as a folder link; `declared` decides whether its manifest still lists the dependency. */
async function linkedProfile(declared: boolean) {
  const root = await mkdtemp(join(tmpdir(), 'market-link-'))
  roots.push(root)
  const profileDir = join(root, 'profile')
  const source = join(root, 'source', name)
  const entry = join(profileDir, 'node_modules', name)
  await mkdir(join(profileDir, 'node_modules'), { recursive: true })
  await mkdir(join(source, 'lib'), { recursive: true })
  await writeFile(join(source, 'lib', 'index.js'), 'export const name = "local"\n')
  await writeFile(join(source, 'package.json'), JSON.stringify({ name, version: '0.1.0' }))
  await writeFile(join(profileDir, 'package.json'), JSON.stringify({
    name: 'profile',
    ...(declared ? { dependencies: { [name]: `link:${source}` } } : {}),
  }))
  await symlink(source, entry, process.platform === 'win32' ? 'junction' : 'dir')
  return { profileDir, source, entry }
}

/** The official manager as pnpm behaves: a removal drops the dependency and keeps a link's junction. */
function official(profileDir: string, bundles: BundleInfo[]) {
  const state = { bundles: [...bundles] }
  const manifestPath = join(profileDir, 'package.json')
  return {
    state,
    listBundles: vi.fn(async () => [...state.bundles]),
    listPlugins: vi.fn(async () => []),
    installBundle: vi.fn(async (spec: string) => {
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { dependencies?: Record<string, string> }
      manifest.dependencies = { ...manifest.dependencies, [name]: spec }
      await writeFile(manifestPath, JSON.stringify(manifest))
      state.bundles.push(installed())
      return applied('install', spec, { bundle: name, version: '0.1.0' })
    }),
    setBundleEnabled: vi.fn(async () => applied('enable', name)),
    removeBundle: vi.fn(async (removed: string) => {
      state.bundles = state.bundles.filter(bundle => bundle.name !== removed)
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { dependencies?: Record<string, string> }
      delete manifest.dependencies?.[removed]
      await writeFile(manifestPath, JSON.stringify(manifest))
      return applied('remove', removed)
    }),
  }
}

function catalog(): CatalogSnapshot {
  return {
    schemaVersion: '1.0.0',
    source: {
      sourceRecordId: 'source-1',
      providerId: DSH_1024STORE_PROVIDER_ID,
      adapterId: DSH_1024STORE_ADAPTER_ID,
      registrationKind: 'built-in',
      fetchedAt: '2026-08-25T00:00:00.000Z',
      finalUrl: 'https://deepseek1024.com/api/v2/plugins',
    },
    items: [{
      id: 'example/tb-plugin-local-dev',
      name,
      displayName: 'Local Dev',
      summary: 'Fixture plugin',
      package: { registry: 'npm', name },
      provenance: { sourceRecordId: 'source-1', providerId: DSH_1024STORE_PROVIDER_ID, itemId: 'example/tb-plugin-local-dev' },
    }],
    page: {},
  }
}

describe('plugins installed from a local folder', () => {
  it('names the folder behind the link in the Installed view and the uninstall preview', async () => {
    const { profileDir, source } = await linkedProfile(true)
    const service = new MarketInstallService(() => ({ name: 'desktop', dir: profileDir }), official(profileDir, [installed()]), { verify: vi.fn() })

    await expect(service.listInstallations(signal())).resolves.toMatchObject([{ packageName: name, localSource: source }])
    await expect(service.previewUninstallPackage(name, signal())).resolves.toMatchObject({ action: 'uninstall', localSource: source })
  })

  it('leaves a registry installation unmarked', async () => {
    const { profileDir, entry } = await linkedProfile(true)
    const { unlink, writeFile, mkdir } = await import('node:fs/promises')
    await unlink(entry)
    await mkdir(entry)
    await writeFile(join(profileDir, 'package.json'), JSON.stringify({
      name: 'profile',
      dependencies: { [name]: 'https://example.invalid/tb-plugin-local-dev-0.1.0.tgz' },
    }))
    const service = new MarketInstallService(() => ({ name: 'desktop', dir: profileDir }), official(profileDir, [installed()]), { verify: vi.fn() })

    await expect(service.listInstallations(signal())).resolves.toMatchObject([{ packageName: name }])
    await expect(service.listInstallations(signal())).resolves.not.toMatchObject([{ localSource: expect.anything() }])
  })

  it('uninstalling removes the link and nothing in the developer’s folder', async () => {
    const { profileDir, source, entry } = await linkedProfile(true)
    const service = new MarketInstallService(() => ({ name: 'desktop', dir: profileDir }), official(profileDir, [installed()]), { verify: vi.fn() })

    const preview = await service.previewUninstallPackage(name, signal())
    await expect(service.executePreview(preview.intent, signal())).resolves.toMatchObject({ action: 'uninstall', application: 'applied' })

    await expect(lstat(entry)).rejects.toThrow()
    await expect(readFile(join(source, 'lib', 'index.js'), 'utf8')).resolves.toBe('export const name = "local"\n')
  })

  it('installing over a link pnpm left behind takes the link out before the registry version arrives', async () => {
    const { profileDir, source, entry } = await linkedProfile(false)
    const manager = official(profileDir, [])
    const service = new MarketInstallService(() => ({ name: 'desktop', dir: profileDir }), manager, { verify: vi.fn(async () => ({ version: '1.0.0' })) })
    service.observeCatalog(catalog())

    const preview = await service.previewInstall('source-1', 'example/tb-plugin-local-dev', signal())
    await expect(service.executePreview(preview.intent, signal())).resolves.toMatchObject({ action: 'install', application: 'applied' })

    expect(manager.installBundle.mock.calls).toEqual([[`${name}@1.0.0`, { enabled: true, saveExact: true }]])
    await expect(lstat(entry)).rejects.toThrow()
    await expect(readFile(join(source, 'lib', 'index.js'), 'utf8')).resolves.toBe('export const name = "local"\n')
    await expect(service.listInstallations(signal())).resolves.not.toMatchObject([{ localSource: expect.anything() }])
  })
})
