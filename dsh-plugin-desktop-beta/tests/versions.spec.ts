import { describe, expect, it } from 'vitest'
import { compareVersions, isNewerVersion } from '../src/versions.ts'

describe('compareVersions', () => {
  it('orders numeric segments left to right', () => {
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0)
    expect(compareVersions('1.2.0', '1.10.0')).toBe(-1)
    expect(compareVersions('2.0.0', '1.99.99')).toBe(1)
    expect(compareVersions('v1.2.3', '1.2.3')).toBe(0)
    expect(compareVersions('1.3', '1.2.9')).toBe(1)
  })

  it('ranks a release above its prereleases', () => {
    expect(compareVersions('1.0.0', '1.0.0-beta.2')).toBe(1)
    expect(compareVersions('1.0.0-beta.2', '1.0.0')).toBe(-1)
    expect(compareVersions('1.0.0-beta.2', '1.0.0-beta.3')).toBe(-1)
    expect(compareVersions('1.0.0-beta', '1.0.0-beta.1')).toBe(-1)
  })

  it('sorts numeric prerelease ids below alphanumeric ones', () => {
    expect(compareVersions('1.0.0-2', '1.0.0-alpha')).toBe(-1)
    expect(compareVersions('1.0.0-alpha', '1.0.0-2')).toBe(1)
  })
})

describe('isNewerVersion', () => {
  it('answers whether a bundled tarball supersedes the installed spec', () => {
    expect(isNewerVersion('0.3.18', '0.3.15')).toBe(true)
    expect(isNewerVersion('0.3.15', '0.3.18')).toBe(false)
    expect(isNewerVersion('0.3.18', '0.3.18')).toBe(false)
    expect(isNewerVersion('1.0.0', '1.0.0-beta.4')).toBe(true)
  })
})