import { readFile } from 'node:fs/promises'
import type { Context } from '@luckylillia-dev/plugin-sdk'
import { detectMediaType, MAX_SIZE, type Image, type MediaKind } from './image.js'
import { checkProvenance, provenanceService, type ProvenanceResult } from './provenance.js'
import type { SynthIdClient } from './synthid.js'
import { describeSynthIdFailure, formatSynthId, SynthIdError } from './synthid-result.js'
import { judgeByVision, type VisionResult } from './vision.js'
import type { Config } from './index.js'

export type TestMethod = 'provenance' | 'synthid' | 'vision'

export interface TestDetectResult {
  method: TestMethod
  ok: boolean
  summary: string
  details?: string[]
  latency: number
  media: { kind: MediaKind; type: string; size: number }
}

export interface TestDetectDeps {
  ctx: Context
  synthid: SynthIdClient
  getConfig: () => Config
  isActive: () => boolean
  describeFailure: (error: unknown, noun: string) => string
}

const METHODS = new Set<string>(['provenance', 'synthid', 'vision'])
const SAMPLE_IMAGE = new URL('../assets/synthid-login-check.jpg', import.meta.url)
const NO_STORE = { 'Cache-Control': 'no-store' }

const VERDICT_TEXT: Record<VisionResult['verdict'], string> = {
  ai: '疑似 AI 生成',
  real: '更像人工创作',
  unsure: '看不出来',
}

const VALIDATION_TEXT: Record<NonNullable<ProvenanceResult['validation_state']>, string> = {
  trusted: '受信任',
  valid: '有效',
  invalid: '无效',
  not_present: '无凭证',
}

const CONFIDENCE_TEXT: Record<'very-high' | 'high' | 'medium', string> = {
  'very-high': '极高',
  high: '高',
  medium: '中',
}

function isSecretMask(value: unknown): boolean {
  return typeof value === 'string' && (value === '********' || value.startsWith('********#'))
}

function parseOverride(raw: FormDataEntryValue | null): Record<string, unknown> | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  const parsed: unknown = JSON.parse(raw)
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : undefined
}

function formatProvenanceDetails(results?: ProvenanceResult[]): string[] {
  if (!Array.isArray(results) || !results.length) return []
  return results.map(item => {
    const label = item.type === 'c2pa' ? 'C2PA' : item.type === 'synthid' ? 'SynthID' : String(item.type)
    const outcome = item.outcome === 'detected' ? '已检出' : '未检出'
    const meta: string[] = []
    if (item.validation_state && Object.hasOwn(VALIDATION_TEXT, item.validation_state)) {
      meta.push(VALIDATION_TEXT[item.validation_state])
    }
    if (typeof item.issuer === 'string' && item.issuer.trim()) meta.push(`签发方：${item.issuer.trim()}`)
    if (typeof item.model === 'string' && item.model.trim()) meta.push(`模型：${item.model.trim()}`)
    return meta.length ? `${label}：${outcome}（${meta.join('，')}）` : `${label}：${outcome}`
  })
}

async function readUpload(form: FormData): Promise<{ image: Image; kind: MediaKind } | Response> {
  const file = form.get('file')
  const useSample = form.get('sample') === '1'
  let bytes: Uint8Array
  if (file instanceof Blob && file.size > 0) {
    if (file.size > MAX_SIZE.video) {
      return Response.json({ success: false, message: '文件超过 100 MB 大小上限。' }, { status: 400, headers: NO_STORE })
    }
    bytes = new Uint8Array(await file.arrayBuffer())
  } else if (useSample) {
    try {
      bytes = new Uint8Array(await readFile(SAMPLE_IMAGE))
    } catch {
      return Response.json({ success: false, message: '无法读取内置示例图，请手动选择图片。' }, { status: 500, headers: NO_STORE })
    }
  } else {
    return Response.json({ success: false, message: '请先选择要测试的图片或视频，或使用内置示例图。' }, { status: 400, headers: NO_STORE })
  }

  const detected = detectMediaType(bytes)
  if (!detected) {
    return Response.json({
      success: false,
      message: '不支持的文件格式，请上传常见图片（JPG、PNG、WebP、GIF 等）或视频（MP4、MOV、WebM）。',
    }, { status: 400, headers: NO_STORE })
  }
  if (bytes.byteLength > MAX_SIZE[detected.kind]) {
    const label = detected.kind === 'video' ? '视频超过 100 MB，无法检测。' : '图片超过 20 MB，无法检测。'
    return Response.json({ success: false, message: label }, { status: 400, headers: NO_STORE })
  }
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  return { image: { data: buffer, type: detected.type }, kind: detected.kind }
}

/** Protected by host WebUI authentication. Runs a single detector against an uploaded or sample file. */
export async function handleTestDetect(deps: TestDetectDeps, request: Request): Promise<Response> {
  const path = new URL(request.url).pathname
  if (path !== '/api/aiimgdetector/test') {
    return Response.json({ success: false, message: 'not found' }, { status: 404, headers: NO_STORE })
  }
  if (request.method !== 'POST') {
    return Response.json({ success: false, message: 'method not allowed' }, { status: 405, headers: NO_STORE })
  }
  if (!deps.isActive()) {
    return Response.json({ success: false, message: '插件已停用，无法执行测试检测。' }, { status: 503, headers: NO_STORE })
  }

  let form: FormData
  try {
    form = await request.formData()
  } catch {
    return Response.json({ success: false, message: '请求格式无效，请使用表单上传文件。' }, { status: 400, headers: NO_STORE })
  }

  const rawMethod = form.get('method')
  if (typeof rawMethod !== 'string' || !METHODS.has(rawMethod)) {
    return Response.json({ success: false, message: '不支持的检测方式。' }, { status: 400, headers: NO_STORE })
  }
  const method = rawMethod as TestMethod

  let override: Record<string, unknown> | undefined
  try {
    override = parseOverride(form.get('config'))
  } catch {
    return Response.json({ success: false, message: '配置参数格式无效。' }, { status: 400, headers: NO_STORE })
  }

  const uploaded = await readUpload(form)
  if (uploaded instanceof Response) return uploaded

  const { image, kind } = uploaded
  const noun = kind === 'video' ? '视频' : '图片'
  const media = { kind, type: image.type, size: image.data.byteLength }
  const started = Date.now()
  const reply = (ok: boolean, summary: string, details?: string[]) => {
    const data: TestDetectResult = {
      method,
      ok,
      summary,
      ...(details?.length ? { details } : {}),
      latency: Date.now() - started,
      media,
    }
    return Response.json({ success: true, data }, { headers: NO_STORE })
  }

  const saved = deps.getConfig()
  const logger = deps.ctx.logger('aiimgdetector')

  if (method === 'provenance') {
    const aiName = typeof override?.ai === 'string'
      ? override.ai
      : saved.provenance ? saved.provenance.ai : ''
    const service = provenanceService(deps.ctx.ai, aiName)
    if (!service) {
      return reply(false, aiName
        ? '所选服务无法用于水印检测，请重新选择 OpenAI 官方服务。'
        : '没有可用于水印检测的 OpenAI 官方服务，请先在 AI 服务中添加。')
    }
    try {
      const answer = await checkProvenance(deps.ctx.ai, service, image)
      const detected = Boolean(answer.results?.some(result => result.outcome === 'detected'))
      const summary = detected ? `${noun}由 OpenAI 制作。` : `未检出 OpenAI 水印（${service}）。`
      return reply(true, summary, formatProvenanceDetails(answer.results))
    } catch (error) {
      logger.warn('test provenance check failed:', (error as Error).message)
      return reply(false, deps.describeFailure(error, noun))
    }
  }

  if (method === 'synthid') {
    let timeout: number | undefined
    if (override && Object.hasOwn(override, 'timeout') && override.timeout !== undefined && override.timeout !== null && override.timeout !== '') {
      const parsed = Number(override.timeout)
      if (!Number.isInteger(parsed) || parsed < 1000 || parsed > 120_000) {
        return reply(false, '检测超时需在 1 到 120 秒之间。')
      }
      timeout = parsed
    }
    let refreshToken: string | undefined
    if (typeof override?.refreshToken === 'string') {
      const trimmed = override.refreshToken.trim()
      // Masked values from the settings form refer to the already saved secret.
      if (trimmed && !isSecretMask(trimmed)) refreshToken = trimmed
    }
    try {
      const detectOverride = timeout !== undefined || refreshToken !== undefined
        ? { ...(timeout !== undefined ? { timeout } : {}), ...(refreshToken !== undefined ? { refreshToken } : {}) }
        : undefined
      const result = detectOverride
        ? await deps.synthid.detect(image, detectOverride)
        : await deps.synthid.detect(image)
      if (result.status === 'quota_exceeded') {
        const error = new SynthIdError('rate-limit', 'SynthID account quota exceeded', undefined, result.retryAfterSeconds)
        return reply(false, describeSynthIdFailure(error, noun))
      }
      const details: string[] = []
      if (result.status === 'detected') {
        if (result.source) details.push(`识别来源：${result.source}`)
        if (result.confidence) details.push(`置信度：${CONFIDENCE_TEXT[result.confidence]}`)
      }
      return reply(true, formatSynthId(result, noun), details)
    } catch (error) {
      if (error instanceof SynthIdError && error.kind === 'config') {
        return reply(false, '登录凭据（refresh_token）格式或超时设置无效。')
      }
      logger.warn('test SynthID check failed:', (error as Error).message)
      return reply(false, deps.describeFailure(error, noun))
    }
  }

  // vision
  if (kind === 'video') {
    return reply(false, '多模态模型仅支持图片，不支持视频。')
  }
  const visionOptions = {
    ai: typeof override?.ai === 'string' ? override.ai : saved.vision ? saved.vision.ai : '',
    model: typeof override?.model === 'string' ? override.model : saved.vision ? saved.vision.model : '',
  }
  try {
    const result = await judgeByVision(deps.ctx.ai, visionOptions, image)
    if (!result) return reply(false, '看图模型没有返回检测结果，暂时无法判断。')
    if (result.raw) return reply(true, `${result.model} 判断：${result.raw}`)
    const head = result.confidence
      ? `${VERDICT_TEXT[result.verdict]}（置信度 ${result.confidence}%）`
      : VERDICT_TEXT[result.verdict]
    return reply(true, `${result.model} 判断：${head}`, result.reasons)
  } catch (error) {
    logger.warn('test vision check failed:', (error as Error).message)
    return reply(false, deps.describeFailure(error, noun))
  }
}
