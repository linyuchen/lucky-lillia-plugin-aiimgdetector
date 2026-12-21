import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import * as Provider from '@luckylillia-dev/plugin-aiprovider'
import * as AiImgDetector from '../src/index.js'
import { SynthIdClient } from '../src/synthid.js'
import { SynthIdError } from '../src/synthid-result.js'
import { completion, FakeAnswer, FakeCall, mockStdHttp, PNG, startFakeAi } from './fakeAi.js'

const MP4 = Buffer.from([0, 0, 0, 0x18, ...Buffer.from('ftypisom'), 0, 0, 2, 0, ...Buffer.from('isomiso2'), 0, 0, 0, 8, ...Buffer.from('free')])

let app: TestApp
let fake: Awaited<ReturnType<typeof startFakeAi>>
let provenance: FakeAnswer
let vision: FakeAnswer
let synthid: MockInstance<SynthIdClient['detect']>
let testFetch!: (request: Request) => Promise<Response>
let registeredRoutes: Array<{ prefix: string; options?: { public?: boolean } }>

const verdict = (value: unknown) => completion(JSON.stringify(value), 'vision-model-2026')

function route(call: FakeCall): FakeAnswer | undefined {
  if (call.path === '/openai/v1/content_provenance_checks') return provenance
  if (call.path === '/vision/v1/chat/completions') return vision
}

async function setup(config: Partial<AiImgDetector.Config> = {}, extraAis: Partial<Provider.AiConfig>[] = [], emptyServices = false) {
  mockStdHttp(app, (requested, init, _options, realFetch) => {
    const local = requested.startsWith('https://api.openai.com/v1/')
      ? fake.url + '/openai/v1/' + requested.slice('https://api.openai.com/v1/'.length)
      : requested
    if (!String(local).startsWith(fake.url + '/')) throw new Error('unexpected external request in test')
    return realFetch(local, init)
  })
  registeredRoutes = []
  app.ctx.provide('webuiServer')
  app.ctx.set('webuiServer', {
    route: (prefix: string, handler: { fetch: typeof testFetch }, options?: { public?: boolean }) => {
      registeredRoutes.push({ prefix, options })
      if (prefix === '/api/aiimgdetector/test') testFetch = handler.fetch
      return () => {}
    },
  })
  await app.ctx.plugin(Provider, {
    ais: emptyServices ? [] : [
      { name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-openai', models: ['gpt-4o'] },
      { name: 'Vision', baseUrl: `${fake.url}/vision/v1`, apiKey: 'sk-vision', models: ['vision-model', 'vision-large'] },
      ...extraAis,
    ],
    default: 'Vision',
  })
  await vi.waitFor(() => expect(app.ctx.get('ai')).toBeTruthy())
  const rawFiber = app.ctx.use(AiImgDetector, { cooldown: 0, provenance: { ai: '' }, synthid: false, vision: { ai: '', model: '' }, ...config })
  await rawFiber
  await vi.waitFor(() => expect(testFetch).toBeTypeOf('function'))
  return { dispose: rawFiber.dispose.bind(rawFiber), update: rawFiber.update.bind(rawFiber) }
}

function makeForm(fields: {
  method?: string
  file?: { bytes: Uint8Array; name: string; type?: string }
  sample?: boolean
  config?: unknown
}): FormData {
  const form = new FormData()
  if (fields.method !== undefined) form.append('method', fields.method)
  if (fields.file) {
    const copy = new Uint8Array(fields.file.bytes)
    form.append('file', new Blob([copy], { type: fields.file.type ?? 'application/octet-stream' }), fields.file.name)
  }
  if (fields.sample) form.append('sample', '1')
  if (fields.config !== undefined) form.append('config', typeof fields.config === 'string' ? fields.config : JSON.stringify(fields.config))
  return form
}

async function postTest(form: FormData, url = 'http://localhost/api/aiimgdetector/test', method = 'POST') {
  return testFetch(new Request(url, { method, body: method === 'POST' ? form : undefined }))
}

beforeEach(async () => {
  provenance = {
    json: {
      object: 'content_provenance_check',
      created_at: 1,
      results: [
        { type: 'c2pa', outcome: 'not_detected', validation_state: 'trusted', issuer: 'Google LLC' },
        { type: 'synthid', outcome: 'not_detected' },
      ],
    },
  }
  vision = { json: verdict({ verdict: 'ai', confidence: 88, reasons: ['手指关节融合', '背景文字畸变'] }) }
  synthid = vi.spyOn(SynthIdClient.prototype, 'detect').mockResolvedValue({ status: 'detected', source: 'google', confidence: 'high' })
  fake = await startFakeAi(route)
  app = await createTestApp()
})

afterEach(async () => {
  await app.dispose()
  await fake.close()
  vi.restoreAllMocks()
})

describe('WebUI test detection route', () => {
  it('registers /api/aiimgdetector/test behind WebUI authentication and validates requests', async () => {
    await setup()
    expect(registeredRoutes).toContainEqual({ prefix: '/api/aiimgdetector/test', options: { public: false } })

    expect((await postTest(makeForm({ method: 'provenance', sample: true }), 'http://localhost/api/aiimgdetector/test/extra')).status).toBe(404)
    expect((await postTest(makeForm({ method: 'provenance', sample: true }), 'http://localhost/api/aiimgdetector/test', 'GET')).status).toBe(405)

    const badMethod = await postTest(makeForm({ method: 'other', sample: true }))
    expect(badMethod.status).toBe(400)
    expect(badMethod.headers.get('cache-control')).toBe('no-store')

    const badConfig = await postTest(makeForm({ method: 'provenance', sample: true, config: '{bad' }))
    expect(badConfig.status).toBe(400)

    const missingFile = await postTest(makeForm({ method: 'provenance' }))
    expect(missingFile.status).toBe(400)

    const fakeImage = await postTest(makeForm({
      method: 'provenance',
      file: { bytes: Buffer.from('not really a png'), name: 'fake.png', type: 'image/png' },
    }))
    expect(fakeImage.status).toBe(400)
  })

  it('tests OpenAI provenance with uploaded files, built-in sample, and unsaved form override', async () => {
    await setup({}, [
      { name: 'Second OpenAI', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-second', models: ['gpt-4o'] },
    ])

    const notDetected = await postTest(makeForm({
      method: 'provenance',
      file: { bytes: PNG, name: 'pic.png', type: 'image/png' },
    }))
    expect(notDetected.status).toBe(200)
    const body1 = await notDetected.json() as any
    expect(body1.success).toBe(true)
    expect(body1.data).toMatchObject({
      method: 'provenance',
      ok: true,
      summary: '未检出 OpenAI 水印（OpenAI）。',
      media: { kind: 'image', type: 'image/png', size: PNG.byteLength },
    })
    expect(body1.data.details).toEqual([
      'C2PA：未检出（受信任，签发方：Google LLC）',
      'SynthID：未检出',
    ])

    provenance = {
      json: {
        object: 'content_provenance_check',
        created_at: 2,
        results: [{ type: 'synthid', outcome: 'detected' }],
      },
    }
    const sampleRes = await postTest(makeForm({
      method: 'provenance',
      sample: true,
      config: { ai: 'Second OpenAI' },
    }))
    const body2 = await sampleRes.json() as any
    expect(body2.data).toMatchObject({
      method: 'provenance',
      ok: true,
      summary: '图片由 OpenAI 制作。',
      details: ['SynthID：已检出'],
      media: { kind: 'image', type: 'image/jpeg' },
    })
    expect(fake.calls.at(-1)?.headers.authorization).toBe('Bearer sk-second')
  })

  it('reports missing official OpenAI service clearly', async () => {
    await setup({}, [], true)
    const res = await postTest(makeForm({ method: 'provenance', sample: true }))
    const body = await res.json() as any
    expect(res.status).toBe(200)
    expect(body.data).toMatchObject({
      method: 'provenance',
      ok: false,
      summary: '没有可用于水印检测的 OpenAI 官方服务，请先在 AI 服务中添加。',
    })
  })

  it('tests SynthID with unsaved form overrides, ignores masked tokens, and handles errors', async () => {
    await setup()

    const withOverride = await postTest(makeForm({
      method: 'synthid',
      file: { bytes: MP4, name: 'clip.mp4', type: 'video/mp4' },
      config: { timeout: 45_000, refreshToken: 'fresh-token-value' },
    }))
    const body1 = await withOverride.json() as any
    expect(body1.data).toMatchObject({
      method: 'synthid',
      ok: true,
      summary: '视频是 Google 生成',
      details: ['识别来源：google', '置信度：高'],
      media: { kind: 'video', type: 'video/mp4', size: MP4.byteLength },
    })
    expect(synthid).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'video/mp4' }),
      { timeout: 45_000, refreshToken: 'fresh-token-value' },
    )

    synthid.mockClear()
    await postTest(makeForm({
      method: 'synthid',
      sample: true,
      config: { refreshToken: '********#saved' },
    }))
    expect(synthid).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'image/jpeg' }))

    const badTimeout = await postTest(makeForm({
      method: 'synthid',
      sample: true,
      config: { timeout: 500 },
    }))
    expect((await badTimeout.json() as any).data).toMatchObject({
      ok: false,
      summary: '检测超时需在 1 到 120 秒之间。',
    })

    synthid.mockResolvedValueOnce({ status: 'quota_exceeded', retryAfterSeconds: 42 })
    const quota = await postTest(makeForm({ method: 'synthid', sample: true }))
    expect((await quota.json() as any).data).toMatchObject({
      ok: false,
      summary: '检测额度暂时用完，请约 42 秒后再试。',
    })

    synthid.mockRejectedValueOnce(new SynthIdError('auth', 'not logged in'))
    const authFail = await postTest(makeForm({ method: 'synthid', sample: true }))
    expect((await authFail.json() as any).data).toMatchObject({
      ok: false,
      summary: '检测服务尚未登录或登录已失效，请在插件设置中完成登录。',
    })
  })

  it('tests vision model with unsaved form overrides and rejects videos', async () => {
    await setup({}, [
      { name: 'Second Vision', baseUrl: `${fake.url}/vision/v1`, apiKey: 'sk-vision-2', models: ['vision-large'] },
    ])

    const res = await postTest(makeForm({
      method: 'vision',
      file: { bytes: PNG, name: 'pic.png', type: 'image/png' },
      config: { ai: 'Second Vision', model: 'vision-large' },
    }))
    const body = await res.json() as any
    expect(body.data).toMatchObject({
      method: 'vision',
      ok: true,
      summary: 'vision-model-2026 判断：疑似 AI 生成（置信度 88%）',
      details: ['手指关节融合', '背景文字畸变'],
    })
    const call = fake.calls.find(c => c.path.endsWith('/chat/completions'))!
    expect(call.headers.authorization).toBe('Bearer sk-vision-2')
    expect(call.json.model).toBe('vision-large')

    const videoRes = await postTest(makeForm({
      method: 'vision',
      file: { bytes: MP4, name: 'clip.mp4', type: 'video/mp4' },
    }))
    expect((await videoRes.json() as any).data).toMatchObject({
      method: 'vision',
      ok: false,
      summary: '多模态模型仅支持图片，不支持视频。',
    })
  })

  it('returns 503 after the plugin is disposed', async () => {
    const fiber = await setup()
    await fiber.dispose()
    const res = await postTest(makeForm({ method: 'provenance', sample: true }))
    expect(res.status).toBe(503)
  })
})
