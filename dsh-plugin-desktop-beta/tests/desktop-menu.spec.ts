import { expect, it, vi } from 'vitest'
import { desktopMenu } from '../src/desktop-menu.ts'
import { DEFAULT_PREFERENCES, type DesktopState } from '../src/desktop-contract.ts'
import { APPIMAGE_RELAUNCH_SCRIPT, MAC_RELAUNCH_SCRIPT, appImageExtractingRuntimePid, appImageRelaunchEnvironment, relaunchApp, relaunchArguments, type RelaunchSpawn } from '../src/relaunch.ts'

const state: DesktopState = {
  selected: 'desktop', profiles: ['desktop', 'work', 'broken'], unavailableProfiles: ['broken'],
  preferences: { ...DEFAULT_PREFERENCES }, features: { market: true, remoteControl: false },
  phase: 'ready', busy: false, failure: '', safeMode: false, home: '/fixture', platform: 'darwin',
  version: '0.1.0-dev.0', trayAvailable: true, notificationsAvailable: true,
  browserUrl: null, lan: null, checkpoint: null, logs: '',
}

it('keeps the tray menu to the traveler-facing commands in their original order', () => {
  const run = vi.fn()
  const show = vi.fn()
  const menu = desktopMenu(state, 'zh-CN', show, run)
  expect(menu.filter(item => item.type !== 'separator').map(item => item.label)).toEqual([
    '打开 TripBuddy', '重新加载界面', '重启应用', '设置…', '退出应用',
  ])
  ;(menu[0]!.click as () => void)()
  expect(show).toHaveBeenCalledOnce()
  expect(run).not.toHaveBeenCalled()
  ;(menu.find(item => item.label === '重新加载界面')!.click as () => void)()
  expect(run).toHaveBeenLastCalledWith({ type: 'reload' })
  ;(menu.find(item => item.label === '重启应用')!.click as () => void)()
  expect(run).toHaveBeenLastCalledWith({ type: 'restart-app' })
  ;(menu.find(item => item.label === '设置…')!.click as () => void)()
  expect(run).toHaveBeenLastCalledWith({ type: 'controls' })
  expect(menu.find(item => item.label === '设置…')!.accelerator).toBe('CmdOrCtrl+,')
  ;(menu.find(item => item.label === '退出应用')!.click as () => void)()
  expect(run).toHaveBeenLastCalledWith({ type: 'quit' })
  expect(menu.at(-1)!.accelerator).toBe('CmdOrCtrl+Q')
})

it('leads the application menu with About because the window has no tray to open', () => {
  const run = vi.fn()
  const show = vi.fn()
  const menu = desktopMenu(state, 'en', show, run, 'application')
  expect(menu[0]!.label).toBe('About TripBuddy')
  ;(menu[0]!.click as () => void)()
  expect(run).toHaveBeenCalledWith({ type: 'about' })
  expect(show).not.toHaveBeenCalled()
  expect(desktopMenu(state, 'zh-CN', show, run, 'application')[0]!.label).toBe('关于 TripBuddy')
})

it('disables busy commands, keeps quit and settings, and only advertises updates on supported platforms', () => {
  const menu = desktopMenu({ ...state, busy: true, platform: 'linux', updates: { phase: 'idle', installable: false } }, 'en', vi.fn(), vi.fn())
  expect(menu.find(item => item.label === 'Reload Interface')!.enabled).toBe(false)
  expect(menu.find(item => item.label === 'Restart App')!.enabled).toBe(false)
  expect(menu.find(item => item.label === 'Settings…')!.enabled).toBe(true)
  expect(menu.at(-1)!.enabled).not.toBe(false)
  expect(menu.some(item => item.label === 'Check for updates')).toBe(true)
  const freebsd = desktopMenu({ ...state, platform: 'freebsd', updates: { phase: 'idle', installable: false } }, 'en', vi.fn(), vi.fn())
  expect(freebsd.some(item => item.label === 'Check for updates')).toBe(false)
})

it('checks for updates, downloads an available one and installs a downloaded one', () => {
  const run = vi.fn()
  const available = desktopMenu({ ...state, platform: 'win32', updates: { phase: 'available', version: '2.0.22-beta.1', installable: true } }, 'zh-CN', vi.fn(), run)
  const item = available.find(entry => entry.label === '发现新版本 2.0.22-beta.1')!
  expect(item.enabled).toBe(true)
  ;(item.click as () => void)()
  expect(run).toHaveBeenLastCalledWith({ type: 'download-update' })
  const ready = desktopMenu({ ...state, platform: 'win32', updates: { phase: 'ready', version: '2.0.22-beta.1', installable: true } }, 'zh-CN', vi.fn(), run)
  ;(ready.find(entry => entry.label === '2.0.22-beta.1 已下载，安装并重启')!.click as () => void)()
  expect(run).toHaveBeenLastCalledWith({ type: 'install-update' })
  const idle = desktopMenu({ ...state, platform: 'darwin', updates: { phase: 'idle', installable: true } }, 'en', vi.fn(), run)
  ;(idle.find(entry => entry.label === 'Check for updates')!.click as () => void)()
  expect(run).toHaveBeenLastCalledWith({ type: 'check-updates' })
})
it('preserves application arguments while replacing one-shot launch modes', () => {
  const argv = ['/fixture/lib/main.js', '--next-recovery', '--next-safe-mode', '--next-onboarding', '--next-de-elevated', '--next-keep-elevated', '--example=value']
  expect(relaunchArguments(argv, true, true, true)).toEqual(['/fixture/lib/main.js', '--next-keep-elevated', '--example=value', '--next-recovery'])
  expect(relaunchArguments(argv, false, true, true)).toEqual(['/fixture/lib/main.js', '--next-keep-elevated', '--example=value', '--next-safe-mode'])
  expect(relaunchArguments(argv, false, false, true)).toEqual(['/fixture/lib/main.js', '--next-keep-elevated', '--example=value', '--next-onboarding'])
  expect(relaunchArguments(argv, false, false)).toEqual(['/fixture/lib/main.js', '--next-keep-elevated', '--example=value'])
})

it('hands an AppImage relaunch to a detached shell instead of Electron\'s relauncher', () => {
  const appImage = '/home/user/Apps/DSH-NEXT.AppImage'
  const relaunches: Array<{ args: string[] }> = []
  const spawns: unknown[][] = []
  const child = { on: vi.fn(), unref: vi.fn() }
  const spawn = ((...call: unknown[]) => { spawns.push(call); return child }) as unknown as RelaunchSpawn
  const app = { relaunch: (options: { args: string[] }) => { relaunches.push(options) } }
  const env = { APPIMAGE: appImage, APPDIR: '/tmp/.mount_NEXT', PATH: '/tmp/.mount_NEXT:/tmp/.mount_NEXT/usr/sbin:/usr/bin' }
  relaunchApp(app, ['--example=value'], { env, platform: 'linux', pid: 42, runtimePid: undefined, spawn })
  expect(spawns).toEqual([['/usr/bin/env', ['bash', '-c', APPIMAGE_RELAUNCH_SCRIPT, '42', appImage, '--example=value'],
    { detached: true, stdio: 'ignore', env: { ...env, PATH: '/usr/bin' } }]])
  expect(child.on).toHaveBeenCalledWith('error', expect.any(Function))
  expect(child.unref).toHaveBeenCalledOnce()
  relaunchApp(app, ['--example=value'], { env: { APPIMAGE: '' }, platform: 'linux', spawn })
  relaunchApp(app, ['--example=value'], { env: {}, platform: 'linux', spawn })
  relaunchApp(app, ['--example=value'], { env: { APPIMAGE: appImage }, platform: 'win32', spawn })
  expect(relaunches).toEqual(Array.from({ length: 3 }, () => ({ args: ['--example=value'] })))
  expect(spawns).toHaveLength(1)
})

it('waits for an extracting AppImage runtime and restarts extracted', () => {
  const appImage = '/home/user/Apps/DSH-NEXT.AppImage'
  const spawns: unknown[][] = []
  const spawn = ((...call: unknown[]) => { spawns.push(call); return { on: vi.fn(), unref: vi.fn() } }) as unknown as RelaunchSpawn
  const env = { APPIMAGE: appImage, APPDIR: '/tmp/appimage_extracted_0123abcd' }
  relaunchApp({ relaunch: vi.fn() }, ['--example=value'], { env, platform: 'linux', pid: 42, runtimePid: 41, spawn })
  expect(spawns).toEqual([['/usr/bin/env', ['bash', '-c', APPIMAGE_RELAUNCH_SCRIPT, '42 41', appImage, '--example=value'],
    { detached: true, stdio: 'ignore', env: { ...env, APPIMAGE_EXTRACT_AND_RUN: '1' } }]])
  const exes: Record<string, string> = { '/proc/10/exe': appImage, '/proc/20/exe': '/usr/bin/bash', [appImage]: appImage }
  const resolve = (path: string) => { const target = exes[path]; if (target === undefined) throw new Error(`ENOENT: ${path}`); return target }
  expect(appImageExtractingRuntimePid(appImage, 10, resolve)).toBe(10)
  expect(appImageExtractingRuntimePid(appImage, 20, resolve)).toBeUndefined()
  expect(appImageExtractingRuntimePid(appImage, 30, resolve)).toBeUndefined()
})

it('leaves search paths alone outside an AppImage mount', () => {
  expect(appImageRelaunchEnvironment({ PATH: '/usr/bin' })).toEqual({ PATH: '/usr/bin' })
  expect(appImageRelaunchEnvironment({ APPDIR: '/tmp/.mount_NEXT', LD_LIBRARY_PATH: '/tmp/.mount_NEXT/usr/lib' })).toEqual({ APPDIR: '/tmp/.mount_NEXT' })
})

it('restarts a macOS app that LaunchServices started through LaunchServices once this process exits (#1515)', () => {
  const executable = '/Applications/TripBuddy.app/Contents/MacOS/TripBuddy'
  const relaunches: Array<{ args: string[] }> = []
  const spawns: unknown[][] = []
  const child = { on: vi.fn(), unref: vi.fn() }
  const spawn = ((...call: unknown[]) => { spawns.push(call); return child }) as unknown as RelaunchSpawn
  const app = { relaunch: (options: { args: string[] }) => { relaunches.push(options) } }
  const env = { __CFBundleIdentifier: 'com.tripbuddy.desktop', PATH: '/usr/bin:/bin' }
  relaunchApp(app, ['--example=value'], { env, platform: 'darwin', pid: 42, executable, spawn })
  expect(spawns).toEqual([['/bin/sh', ['-c', MAC_RELAUNCH_SCRIPT, '42', '/Applications/TripBuddy.app', executable, '--example=value'],
    { detached: true, stdio: 'ignore', env }]])
  expect(child.on).toHaveBeenCalledWith('error', expect.any(Function))
  expect(child.unref).toHaveBeenCalledOnce()
  // Runs started from a terminal, a development script or a test harness keep Electron's relauncher and their environment.
  relaunchApp(app, ['--example=value'], { env: { __CFBundleIdentifier: 'com.apple.Terminal' }, platform: 'darwin', executable, spawn })
  relaunchApp(app, ['--example=value'], { env: {}, platform: 'darwin', executable, spawn })
  relaunchApp(app, ['--example=value'], { env, platform: 'darwin', executable: '/usr/local/lib/node_modules/electron/dist/electron', spawn })
  relaunchApp(app, ['--example=value'], { env, platform: 'win32', executable, spawn })
  expect(relaunches).toEqual(Array.from({ length: 4 }, () => ({ args: ['--example=value'] })))
  expect(spawns).toHaveLength(1)
})
