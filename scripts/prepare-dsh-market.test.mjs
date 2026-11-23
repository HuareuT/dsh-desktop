import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { MARKET_PATCH, MARKET_WORKSPACES, latestMarket, marketResolution, prepareMarket, verifyMarket } from './prepare-dsh-market.mjs'

const reply = version => async () => new Response(JSON.stringify({ name: 'dshmarket', version }))
const lockFor = version => `"dshmarket@npm:${version}":\n  version: "${version}"\n\n`
  + `"dshmarket@patch:dshmarket@npm%3A${version}#${MARKET_PATCH}::version=${version}&hash=deadbeef&locator=fixture":\n  version: "${version}"\n`

function fixture(t, version = '1.0.0') {
  const root = mkdtempSync(join(tmpdir(), 'dsh-market-prepare-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const write = (path, data) => writeFileSync(join(root, path), `${JSON.stringify(data, null, 2)}\n`)
  write('package.json', { resolutions: { [`dshmarket@npm:${version}`]: marketResolution(version), other: '2.0.0' } })
  writeFileSync(join(root, 'yarn.lock'), lockFor(version))
  mkdirSync(join(root, '.yarn/patches'), { recursive: true })
  writeFileSync(join(root, MARKET_PATCH), 'diff --git a/client/client.js b/client/client.js\n')
  for (const name of MARKET_WORKSPACES) {
    mkdirSync(join(root, name, 'node_modules/dshmarket'), { recursive: true })
    write(`${name}/package.json`, { name, dependencies: { dshmarket: version, other: '2.0.0' } })
    write(`${name}/node_modules/dshmarket/package.json`, { name: 'dshmarket', version })
  }
  const install = () => {
    for (const name of MARKET_WORKSPACES) {
      const installed = JSON.parse(readFileSync(join(root, name, 'package.json'), 'utf8')).dependencies.dshmarket
      write(`${name}/node_modules/dshmarket/package.json`, { name: 'dshmarket', version: installed })
    }
    writeFileSync(join(root, 'yarn.lock'), lockFor(JSON.parse(readFileSync(join(root, MARKET_WORKSPACES[0], 'package.json'), 'utf8')).dependencies.dshmarket))
  }
  return { root, write, install }
}

test('verifies the committed pin without the network and without writing', async t => {
  const { root } = fixture(t)
  const paths = ['package.json', 'yarn.lock', ...MARKET_WORKSPACES.map(name => `${name}/package.json`)]
  const before = paths.map(path => readFileSync(join(root, path), 'utf8'))
  const version = await prepareMarket(root, { fetcher: () => assert.fail('must not consult npm') })
  assert.equal(version, '1.0.0')
  assert.deepEqual(paths.map(path => readFileSync(join(root, path), 'utf8')), before)
})

test('rejects a workspace declaring another market version', async t => {
  const { root, write } = fixture(t)
  write('dsh-desktop-next/package.json', { name: 'dsh-desktop-next', dependencies: { dshmarket: '1.1.0', other: '2.0.0' } })
  await assert.rejects(prepareMarket(root), /dsh-desktop-next declares dshmarket 1\.1\.0, expected 1\.0\.0/)
})

test('rejects a resolution that lost the desktop patch', async t => {
  const { root, write } = fixture(t)
  write('package.json', { resolutions: { 'dshmarket@npm:1.0.0': 'patch:old', other: '2.0.0' } })
  await assert.rejects(prepareMarket(root), /must carry the desktop patch/)
})

test('rejects a lockfile that does not record the patched pin', async t => {
  const { root } = fixture(t)
  writeFileSync(join(root, 'yarn.lock'), '"dshmarket@npm:1.0.0":\n  version: "1.0.0"\n')
  await assert.rejects(prepareMarket(root), /does not record/)
})

test('rejects a lockfile that still references an older market', async t => {
  const { root } = fixture(t)
  writeFileSync(join(root, 'yarn.lock'), `${lockFor('1.0.0')}"dshmarket@npm:0.9.9":\n  version: "0.9.9"\n`)
  await assert.rejects(prepareMarket(root), /still references dshmarket 0\.9\.9/)
})

test('rejects installed copies at another version', async t => {
  const { root, write } = fixture(t)
  write('dsh-plugin-desktop-beta/node_modules/dshmarket/package.json', { name: 'dshmarket', version: '0.9.0' })
  assert.throws(() => verifyMarket(root), /dsh-plugin-desktop-beta has dshmarket 0\.9\.0 installed, expected 1\.0\.0/)
})

test('--upgrade follows npm latest and rewrites every edition', async t => {
  const { root, install } = fixture(t)
  let queries = 0
  const options = { upgrade: true, fetcher: async (...args) => { queries++; return reply('1.59.0')(...args) }, runInstall: () => install() }
  assert.equal(await prepareMarket(root, options), '1.59.0')
  assert.equal(queries, 1)
  assert.equal(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).resolutions['dshmarket@npm:1.59.0'], marketResolution('1.59.0'))
  for (const name of MARKET_WORKSPACES) {
    assert.equal(JSON.parse(readFileSync(join(root, name, 'package.json'), 'utf8')).dependencies.dshmarket, '1.59.0')
    assert.equal(JSON.parse(readFileSync(join(root, name, 'node_modules/dshmarket/package.json'), 'utf8')).version, '1.59.0')
  }
  assert.equal(await prepareMarket(root), '1.59.0')
})

test('--upgrade restores manifests and the lockfile after an interrupted installation', async t => {
  const { root } = fixture(t)
  const paths = ['package.json', 'yarn.lock', ...MARKET_WORKSPACES.map(name => `${name}/package.json`)]
  const before = paths.map(path => readFileSync(join(root, path), 'utf8'))
  await assert.rejects(prepareMarket(root, { upgrade: true, fetcher: reply('1.59.0'), runInstall: () => {
    writeFileSync(join(root, 'yarn.lock'), 'incomplete')
    throw new Error('interrupted')
  } }), /restored/)
  assert.deepEqual(paths.map(path => readFileSync(join(root, path), 'utf8')), before)
})

test('does not accept an offline or malformed latest response', async () => {
  await assert.rejects(latestMarket(async () => { throw new Error('offline') }), /offline/)
  await assert.rejects(latestMarket(async () => new Response('', { status: 503 })), /503/)
  await assert.rejects(latestMarket(reply('latest')), /invalid/)
  await assert.rejects(latestMarket(async () => new Response(JSON.stringify({ name: 'other', version: '1.0.0' }))), /invalid/)
})

test('all root launch, build and packaging entry points prepare the market first', () => {
  const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const entrypoints = Object.entries(scripts).filter(([name]) => /^(build$|dev(?::|$)|start(?::|$)|package:dir|dist:)/.test(name))
  assert.ok(entrypoints.length >= 18)
  for (const [name, command] of entrypoints) assert.ok(command.startsWith('yarn market:prepare && '), name)
})