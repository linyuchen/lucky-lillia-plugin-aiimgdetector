import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@luckylillia-dev/plugin-sdk'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import { registerDetectTool } from '../src/tools.js'
import { mockStdHttp } from './fakeAi.js'

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
const MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0])

let app: TestApp
let httpSpy: ReturnType<typeof mockStdHttp>
let tools: Map<string, any>
let active: boolean
const verdict = vi.fn(async (media: { type: string }) => `${media.type} 未检测到 AI 水印`)

beforeEach(async () => {
  app = await createTestApp()
  const toolsKey = app.ctx[Context.isolate].tools
  if (toolsKey) await app.ctx.reflect.store[toolsKey]?.ctx?.fiber?.dispose()
  httpSpy = mockStdHttp(app, () => Promise.reject(Error('unmocked request')))
  tools = new Map()
  active = true
  verdict.mockClear()
  registerDetectTool(app.ctx, verdict, () => active)
})
afterEach(async () => {
  await app.dispose()
  vi.restoreAllMocks()
})

async function provideTools() {
  class FakeTools extends Service {
    constructor(ctx: Context) { super(ctx, 'tools') }
    register(tool: any) {
      tools.set(tool.name, tool)
      return () => tools.delete(tool.name)
    }
  }
  const fork = app.ctx.use(FakeTools)
  await vi.waitFor(() => expect(tools.size).toBe(1))
  return { dispose: fork.dispose.bind(fork) }
}
const run = (url: string, byOwner = false) => {
  const tool = tools.get('ai_image_detect')
  return tool.execute(tool.parameters({ url }), { session: { byOwner } })
}
const serve = (...bodies: Uint8Array[]) => {
  for (const body of bodies) httpSpy.mockResolvedValueOnce(new Response(body))
  return httpSpy
}

describe('ai_image_detect', () => {
  it('registers with harness only, and goes away with it', async () => {
    const fork = await provideTools()
    expect(tools.get('ai_image_detect').readonly).toBe(true)
    fork.dispose()
    await vi.waitFor(() => expect(tools.size).toBe(0))
  })

  it('checks images and videos on QQ image servers for anyone', async () => {
    await provideTools()
    serve(PNG)
    expect(await run('https://gchat.qpic.cn/a.png')).toMatchObject({ content: 'image/png 未检测到 AI 水印' })
    // not an image: fetched again as a video
    const fetch = serve(MP4, MP4)
    expect((await run('https://multimedia.nt.qq.com.cn/v')).content).toBe('video/mp4 未检测到 AI 水印')
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it('takes other addresses from owners only, before fetching anything', async () => {
    await provideTools()
    const fetch = serve(PNG)
    expect(await run('http://192.168.1.1/a.png')).toMatchObject({ isError: true, content: expect.stringContaining('只有主人') })
    expect(fetch).not.toHaveBeenCalled()
    expect((await run('https://example.com/a.png', true)).content).toBe('image/png 未检测到 AI 水印')
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('fails clearly when the download or the check fails, or the plugin stopped', async () => {
    await provideTools()
    httpSpy.mockResolvedValue(new Response('nope', { status: 404 }))
    expect(await run('https://gchat.qpic.cn/a.png')).toMatchObject({ isError: true, content: expect.stringContaining('下载失败') })
    httpSpy.mockResolvedValueOnce(new Response(PNG))
    verdict.mockRejectedValueOnce(new Error('boom'))
    expect(await run('https://gchat.qpic.cn/a.png')).toMatchObject({ isError: true, content: '检测失败：boom' })
    httpSpy.mockResolvedValueOnce(new Response(PNG))
    active = false
    expect(await run('https://gchat.qpic.cn/a.png')).toMatchObject({ isError: true, content: '插件已停用' })
  })
})
