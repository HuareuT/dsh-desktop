/** Preserve the original Desktop tray ordering for the capabilities Next provides. */
import type { MenuItemConstructorOptions } from 'electron'
import type { DesktopCommand, DesktopState } from './desktop-contract.ts'
import { updateAction, updateLabel } from './update-state.ts'

/** Which surface the list is drawn on. The tray keeps the "open the window" lead item the
 *  tray always had; the window's application menu leads with About, as upstream does. */
export type DesktopMenuSurface = 'tray' | 'application'

export function desktopMenu(state: DesktopState, language: string, show: () => void, run: (command: DesktopCommand) => void, surface: DesktopMenuSurface = 'tray'): MenuItemConstructorOptions[] {
  const t = (zh: string, en: string): string => language.toLowerCase().startsWith('zh') ? zh : en
  const action = (label: string, type: DesktopCommand['type'], enabled = true): MenuItemConstructorOptions => ({
    label, enabled: enabled && (!state.busy || type === 'controls'), click: () => run({ type } as DesktopCommand),
    ...(type === 'controls' ? { accelerator: 'CmdOrCtrl+,' } : {}),
  })
  // The tray menu is the end-user surface: it offers what a traveler needs (open, refresh the
  // interface, restart the app, settings, updates) and nothing else. Terminal, diagnostics,
  // safe mode, profile switching, browser links and the recovery assistant stay reachable
  // through the recovery assistant and the command bridge, which is where the people who
  // need them already are.
  const lead: MenuItemConstructorOptions = surface === 'application'
    ? { label: t('关于 TripBuddy', 'About TripBuddy'), click: () => run({ type: 'about' }) }
    : { label: t('打开 TripBuddy', 'Open TripBuddy'), click: show }
  return [
    lead,
    action(t('重新加载界面', 'Reload Interface'), 'reload', state.phase === 'ready'),
    action(t('重启应用', 'Restart App'), 'restart-app'),
    { type: 'separator' },
    action(t('设置…', 'Settings…'), 'controls'),
    ...(['darwin', 'win32', 'linux'].includes(state.platform) && state.updates ? [action(updateLabel(state.updates, language), updateAction(state.updates) ?? 'check-updates', !!updateAction(state.updates))] : []),
    { type: 'separator' },
    { label: t('退出应用', 'Quit App'), accelerator: 'CmdOrCtrl+Q', click: () => run({ type: 'quit' }) },
  ]
}
