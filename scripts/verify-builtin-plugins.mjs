// Verifies the built-in plugin manifest that ships with TripBuddy.
//
// The manifest is the only thing that tells the shell which tarballs are app code. When it is
// malformed the shell starts with no built-in plugins at all (no app center, no account entry)
// and nothing in the build fails, so the shape is checked here against the tarballs on disk.
import { readdirSync, readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const dir = join(root, 'dsh-plugin-desktop-beta', 'builtin-plugins')
const problems = []
const fail = (message) => problems.push(message)

let raw
try {
  raw = JSON.parse(readFileSync(join(dir, 'builtin-plugins.json'), 'utf8'))
} catch (error) {
  fail(`builtin-plugins.json is not readable JSON: ${String(error.message ?? error)}`)
  raw = []
}
if (!Array.isArray(raw)) {
  fail(`builtin-plugins.json must be an array of { name, version, file }, got ${typeof raw}`)
  raw = []
}
if (raw.length === 0) fail('builtin-plugins.json lists no built-in plugins')

/** Reads `package/package.json` out of a npm tarball without a tar dependency. */
function readManifest(tgz) {
  const tar = gunzipSync(readFileSync(tgz))
  for (let offset = 0; offset + 512 <= tar.length;) {
    const name = tar.subarray(offset, offset + 100).toString('utf8').replace(/\0.*$/s, '')
    const size = Number.parseInt(tar.subarray(offset + 124, offset + 136).toString('utf8').replace(/\0.*$/s, '').trim(), 8)
    const type = tar[offset + 156]
    if (name.length === 0) break
    if (type === 0x30 && size > 0 && name.replace(/^\.\//, '') === 'package/package.json') {
      return JSON.parse(tar.subarray(offset + 512, offset + 512 + size).toString('utf8'))
    }
    offset += 512 + Math.ceil(size / 512) * 512
  }
  return undefined
}

const listed = new Set()
for (const [index, entry] of raw.entries()) {
  const where = `builtin-plugins.json[${String(index)}]`
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    fail(`${where} must be an object with { name, version, file }, got ${JSON.stringify(entry)}`)
    continue
  }
  const { name, version, file } = entry
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9._-]{1,62}$/i.test(name)) fail(`${where}: name is missing or invalid`)
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) fail(`${where}: version is missing or invalid (${JSON.stringify(version)})`)
  if (typeof file !== 'string' || file !== `${name}-${version}.tgz`) fail(`${where}: file must be "<name>-<version>.tgz", got ${JSON.stringify(file)}`)
  if (typeof file !== 'string') continue
  if (listed.has(file)) fail(`${where}: ${file} is listed twice`)
  listed.add(file)
  let manifest
  try {
    manifest = readManifest(join(dir, file))
  } catch (error) {
    fail(`${where}: ${file} cannot be read (${String(error.message ?? error)})`)
    continue
  }
  if (manifest === undefined) {
    fail(`${where}: ${file} has no package/package.json`)
    continue
  }
  if (manifest.name !== name) fail(`${where}: ${file} is package ${JSON.stringify(manifest.name)}, not ${JSON.stringify(name)}`)
  if (manifest.version !== version) fail(`${where}: ${file} is version ${JSON.stringify(manifest.version)}, the manifest says ${JSON.stringify(version)}`)
  // A bundle is loaded through its patch file: `dsh.bundle` is either that path or `{ patch }`.
  const bundle = manifest.dsh?.bundle
  const loadsAsBundle = typeof bundle === 'string'
    || (bundle !== null && typeof bundle === 'object' && typeof bundle.patch === 'string')
  if (!loadsAsBundle) fail(`${where}: ${file} does not declare dsh.bundle, so the Host would not load it`)
}

for (const name of readdirSync(dir)) {
  if (/\.tgz$/i.test(name) && !listed.has(name)) fail(`${name} is present but not listed; delete it or list it`)
}

if (problems.length > 0) {
  console.error('verify-builtin-plugins: the built-in plugin manifest does not match the shipped tarballs')
  for (const problem of problems) console.error(`  - ${problem}`)
  process.exit(1)
}
console.log(`verify-builtin-plugins: ${String(raw.length)} built-in plugin(s) match their tarballs`)
