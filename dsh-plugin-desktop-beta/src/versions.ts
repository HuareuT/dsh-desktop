/**
 * SemVer comparison for the tripbuddy-owned paths (built-in plugin seeding, bundled tarball
 * refresh). The plugin market has its own copy; this one only has to agree with it on the
 * ordering that decides whether a bundled tarball is newer than what a profile has installed.
 */
export function compareVersions(left: string, right: string): number {
  const parse = (value: string): { numbers: number[]; prerelease: string[] } => {
    const [core = '', prerelease = ''] = value.replace(/^v/, '').split('-', 2)
    const numbers = core.split('.').map(part => Number.parseInt(part, 10) || 0)
    while (numbers.length < 3) numbers.push(0)
    return { numbers, prerelease: prerelease === '' ? [] : prerelease.split('.') }
  }
  const one = parse(left)
  const two = parse(right)
  for (let index = 0; index < Math.max(one.numbers.length, two.numbers.length); index += 1) {
    const diff = (one.numbers[index] ?? 0) - (two.numbers[index] ?? 0)
    if (diff !== 0) return diff > 0 ? 1 : -1
  }
  if (one.prerelease.length === 0 && two.prerelease.length === 0) return 0
  if (one.prerelease.length === 0) return 1
  if (two.prerelease.length === 0) return -1
  for (let index = 0; index < Math.max(one.prerelease.length, two.prerelease.length); index += 1) {
    const leftPart = one.prerelease[index]
    const rightPart = two.prerelease[index]
    if (leftPart === undefined) return -1
    if (rightPart === undefined) return 1
    const leftNumeric = /^\d+$/.test(leftPart)
    const rightNumeric = /^\d+$/.test(rightPart)
    if (leftNumeric && rightNumeric) {
      const diff = Number(leftPart) - Number(rightPart)
      if (diff !== 0) return diff > 0 ? 1 : -1
      continue
    }
    if (leftNumeric) return -1
    if (rightNumeric) return 1
    if (leftPart !== rightPart) return leftPart > rightPart ? 1 : -1
  }
  return 0
}

export function isNewerVersion(candidate: string, current: string): boolean {
  return compareVersions(candidate, current) > 0
}