import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { pinnedAaCommit, sourceRef } from './aa-pinned-release.mjs'

const commit = '76f97145facf18571724205bcd5cfebecf3592ea'

function fixture(t, provenance) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-aa-pin-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'vendor/agents-anywhere'), { recursive: true })
  if (provenance !== undefined) writeFileSync(join(root, 'vendor/agents-anywhere/provenance.json'), JSON.stringify(provenance))
  return root
}

test('pins the commit recorded in the committed provenance', t => {
  assert.equal(pinnedAaCommit(fixture(t, { commit })), commit)
})

test('refuses to build without a prepared provenance', t => {
  assert.throws(() => pinnedAaCommit(fixture(t)), /provenance\.json is missing/)
})

test('refuses a provenance that does not record a 40-hex commit', t => {
  assert.throws(() => pinnedAaCommit(fixture(t, { commit: 'main' })), /does not record a 40-hex commit/)
  assert.throws(() => pinnedAaCommit(fixture(t, {})), /does not record a 40-hex commit/)
})

test('an explicit DSH_AA_SOURCE_REF wins over the pin', t => {
  const root = fixture(t, { commit })
  assert.equal(sourceRef({}), commit)
  assert.equal(sourceRef({ DSH_AA_SOURCE_REF: 'a'.repeat(40) }), 'a'.repeat(40))
})

test('release entry points build from the pin and verify it with aa:check', () => {
  const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(scripts['aa:prepare-release'], 'node scripts/aa-pinned-release.mjs')
  assert.equal(scripts['aa:prepare-release:latest'], 'node scripts/aa-pinned-release.mjs --upstream')
  assert.equal(scripts['aa:check'], 'node scripts/aa-pinned-release.mjs --check')

  const entries = Object.entries(scripts).filter(([name]) => /^(build$|dev(?::|$)|start(?::|$)|package:dir|dist:)/.test(name))
  assert.ok(entries.length >= 18)
  for (const [name, command] of entries) {
    assert.ok(command.startsWith('yarn market:prepare && '), `${name} prepares the market first`)
    if (name.startsWith('dist:')) assert.ok(command.includes('yarn aa:prepare-release'), `${name} prepares the bridge`)
  }
  for (const [name, command] of entries.filter(([name]) => /^dist:win/.test(name))) {
    assert.ok(command.includes('yarn aa:check'), `${name} verifies the pinned bridge`)
  }
  // --verify-release hard-requires upstream main, so no script may use it implicitly.
  for (const [name, command] of Object.entries(scripts)) {
    assert.ok(!command.includes('--verify-release'), `${name} must not pin a main-only verification`)
  }
})