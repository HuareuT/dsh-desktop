import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// The reviewed Agents-Anywhere bridge commit lives in provenance.json (written by
// prepare-agents-anywhere-release.mjs and committed together with the vendored
// tgz). Building from that commit keeps an installer reproducible; moving to a new
// upstream commit stays an explicit act: run `aa:prepare-release:latest` (tracks
// main) or pass DSH_AA_SOURCE_REF=<40-hex sha> once.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PROVENANCE = 'vendor/agents-anywhere/provenance.json'
const UPSTREAM_REF = 'main'

export function pinnedAaCommit(directory = root) {
  const path = join(directory, PROVENANCE)
  if (!existsSync(path)) {
    throw new Error(`${PROVENANCE} is missing; run corepack yarn aa:prepare-release:latest once to prepare the bridge from upstream main`)
  }
  const { commit } = JSON.parse(readFileSync(path, 'utf8'))
  if (typeof commit !== 'string' || !/^[0-9a-f]{40}$/u.test(commit)) {
    throw new Error(`${PROVENANCE} does not record a 40-hex commit`)
  }
  return commit
}

export function sourceRef(environment = process.env) {
  return environment.DSH_AA_SOURCE_REF ?? pinnedAaCommit()
}

function main(argv) {
  const upstream = argv.includes('--upstream')
  const args = argv.filter(argument => argument !== '--upstream')
  const override = upstream ? undefined : process.env.DSH_AA_SOURCE_REF
  const ref = upstream ? UPSTREAM_REF : sourceRef()
  const origin = upstream
    ? 'explicit upstream main'
    : override ? 'DSH_AA_SOURCE_REF override' : 'provenance.json'
  console.log(`AA source: ${upstream ? UPSTREAM_REF : ref} (${origin})`)
  if (args.includes('--verify-release') && !upstream) {
    throw new Error('--verify-release only accepts upstream main; run corepack yarn aa:prepare-release:latest instead')
  }
  const result = spawnSync(process.execPath, [join(root, 'scripts/prepare-agents-anywhere-release.mjs'), ...args], {
    cwd: root,
    stdio: 'inherit',
    timeout: 1_800_000,
    env: { ...process.env, DSH_AA_SOURCE_REF: ref },
  })
  if (result.error !== undefined) throw result.error
  process.exitCode = result.status ?? 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2))