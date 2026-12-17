import { Schema, type Context } from '@luckylillia-dev/plugin-sdk'
import { download, type Image } from './image.js'

// A tool for the Harness plugin's AI (`ctx.tools`, optional): whether an image or a video was made by AI, through the
// checks this plugin is set up with (OpenAI watermark, SynthID, a vision model), as the plugin's command answers.
// Anyone may check media on QQ's image servers, which chat messages give; any other address is for owners only, as
// it could point the bot at its own network.

// Minimal shape of harness's optional `ctx.tools` service, avoiding a hard package dependency
interface ToolContext {
  session: { byOwner?: boolean }
}
interface ToolResult {
  content: string
  details?: unknown
  isError?: boolean
}
interface ToolDefinition<A = any> {
  name: string
  description: string
  parameters: Schema<any, A>
  readonly?: boolean
  timeout?: number
  execute(args: A, call: ToolContext): Promise<ToolResult>
}
interface HarnessTools {
  register<A>(tool: ToolDefinition<A>): () => void
}

const fail = (content: string): ToolResult => ({ content, isError: true })
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)

/** The media at an address: tried as an image, then as a video */
async function fetchMedia(ctx: Context, url: string, anyHost: boolean): Promise<Image> {
  try {
    return await download(ctx, url, 'image', anyHost)
  } catch (error) {
    if (!/not a supported image/.test(errorText(error))) throw error
    return await download(ctx, url, 'video', anyHost)
  }
}

export function registerDetectTool(ctx: Context, verdict: (media: Image) => Promise<string>, isActive: () => boolean): void {
  ctx.inject(['tools'], scope => {
    const tools = scope.get('tools') as HarnessTools
    const logger = scope.logger('aiimgdetector')
    const tool: ToolDefinition<{ url: string }> = {
      name: 'ai_image_detect',
      description: '检测一张图片或一段视频是不是 AI 生成的（用本插件设置好的 OpenAI 水印、SynthID、看图模型检测），返回结论。'
        + 'url 用聊天记录里图片或视频的地址（QQ 图片服务器）；其他网址只有主人能用。图片最大 20 MB，视频最大 100 MB。',
      parameters: Schema.object({
        url: Schema.string().required().min(1).description('图片或视频地址'),
      }),
      readonly: true,
      timeout: 240_000,
      async execute({ url }, { session }) {
        const anyHost = session?.byOwner === true
        let media: Image
        try {
          media = await fetchMedia(ctx, url.trim(), anyHost)
        } catch (error) {
          const text = errorText(error)
          if (/unsupported image URL/.test(text)) {
            return fail('只能检测 QQ 图片服务器上的图片或视频（聊天记录里的地址）；其他网址只有主人能让我检测')
          }
          logger.warn(`ai_image_detect 下载失败：${text}`)
          return fail(`下载失败：${text}`)
        }
        if (!isActive()) return fail('插件已停用')
        try {
          return { content: await verdict(media), details: { type: media.type, size: media.data.byteLength } }
        } catch (error) {
          logger.warn(`ai_image_detect 失败：${errorText(error)}`)
          return fail(`检测失败：${errorText(error)}`)
        }
      },
    }
    scope.effect(() => tools.register(tool))
  })
}
