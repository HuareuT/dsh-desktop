import type { WebContents } from 'electron'
import { expect, it } from 'vitest'
import { showNotice } from '../src/notice-dialog.ts'

function recorder(result: unknown = 0) {
  const scripts: string[] = []
  const contents = {
    executeJavaScript: (script: string) => {
      scripts.push(script)
      return Promise.resolve(result)
    },
  } as unknown as WebContents
  return { contents, scripts }
}

it('renders a notice card with the title, body and a single confirm button', async () => {
  const { contents, scripts } = recorder(0)
  const answer = await showNotice(contents, { title: '模型列表已是最新', body: '当前 2 个模型。' })
  expect(answer).toBe(0)
  expect(scripts).toHaveLength(1)
  expect(scripts[0]).toContain('模型列表已是最新')
  expect(scripts[0]).toContain('当前 2 个模型。')
  expect(scripts[0]).toContain('确定')
  expect(scripts[0]).toContain('tripbuddy-notice')
})

it('offers the requested buttons and cancels to the last one by default', async () => {
  const { contents, scripts } = recorder(1)
  const answer = await showNotice(contents, {
    title: '模型列表有更新（3 个模型）',
    body: '应用新列表需要重启 Host。',
    buttons: ['立即应用', '稍后'],
  })
  expect(answer).toBe(1)
  expect(scripts[0]).toContain('立即应用')
  expect(scripts[0]).toContain('稍后')
  expect(scripts[0]).toContain('cancel')
})

it('reports a failure when the renderer returns something unexpected', async () => {
  const { contents } = recorder('nope')
  await expect(showNotice(contents, { title: '关于 TripBuddy' })).resolves.toBe(-1)
})

it('reports a failure when the renderer throws', async () => {
  const contents = {
    executeJavaScript: () => Promise.reject(new Error('renderer crashed')),
  } as unknown as WebContents
  await expect(showNotice(contents, { title: '模型服务暂时不可用' })).resolves.toBe(-1)
})