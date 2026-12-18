import type { Context } from '@luckylillia-dev/plugin-sdk'

/** Downloaded once, for every check: an image, or a video (`type` starting with `video/`) */
export interface Image {
  data: ArrayBuffer
  type: string
}

export type MediaKind = 'image' | 'video'

export const MAX_SIZE: Record<MediaKind, number> = { image: 20 * 1024 * 1024, video: 100 * 1024 * 1024 }

export const isVideo = (media: Image) => media.type.startsWith('video/')
// Exact QQ media hosts only. Message senders cannot introduce a domain they
// control, a local address, a different port, or a redirect destination.
const IMAGE_HOSTS = new Set(['gchat.qpic.cn', 'c2cpicdw.qpic.cn', 'multimedia.nt.qq.com.cn'])

function mediaUrl(input: string): URL {
  if (typeof input !== 'string' || input.length > 16 * 1024 || /[\x00-\x20\x7f\\]/.test(input)) throw new Error('unsupported image URL')
  let url: URL
  try { url = new URL(input) } catch { throw new Error('unsupported image URL') }
  if (!['http:', 'https:'].includes(url.protocol) || !IMAGE_HOSTS.has(url.hostname)
    || url.port || url.username || url.password) throw new Error('unsupported image URL')
  // Older QQ adapters return http: URLs for the same CDN. Always use TLS.
  url.protocol = 'https:'
  url.hash = ''
  return url
}

function imageType(bytes: Uint8Array): string | undefined {
  const starts = (...signature: number[]) => signature.every((byte, index) => bytes[index] === byte)
  const text = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end))
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png'
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg'
  if (['GIF87a', 'GIF89a'].includes(text(0, 6))) return 'image/gif'
  if (text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP') return 'image/webp'
  if (starts(0x42, 0x4d)) return 'image/bmp'
  if (starts(0x49, 0x49, 0x2a, 0) || starts(0x4d, 0x4d, 0, 0x2a)) return 'image/tiff'
  if (text(4, 8) === 'ftyp' && bytes.length >= 16) {
    const brands = [text(8, 12)]
    for (let offset = 16; offset + 4 <= Math.min(bytes.length, 64); offset += 4) brands.push(text(offset, offset + 4))
    if (brands.some(brand => ['avif', 'avis'].includes(brand))) return 'image/avif'
    if (brands.some(brand => ['heic', 'heix', 'hevc', 'hevx'].includes(brand))) return 'image/heic'
    if (brands.some(brand => ['mif1', 'msf1'].includes(brand))) return 'image/heif'
  }
}

function videoType(bytes: Uint8Array): string | undefined {
  const text = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end))
  // ISO media (MP4, MOV) that is not an image: the image brands are taken above
  if (text(4, 8) === 'ftyp') return text(8, 12) === 'qt  ' ? 'video/quicktime' : 'video/mp4'
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return 'video/webm'
}

/** Identify an image or video from its file header bytes, ignoring any claimed MIME type. */
export function detectMediaType(bytes: Uint8Array): { kind: MediaKind; type: string } | undefined {
  const image = imageType(bytes)
  if (image) return { kind: 'image', type: image }
  const video = videoType(bytes)
  if (video) return { kind: 'video', type: video }
}

/** A file's address as the bot's own API gave it, not one from a message: QQ's file servers have no fixed hosts */
function fileUrl(input: string): URL {
  let url: URL
  try { url = new URL(input) } catch { throw new Error('unsupported file URL') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('unsupported file URL')
  return url
}

/**
 * An image, or with `kind` video a video, from a QQ media host. `fromApi`: the address came from the bot's API (a
 * file's), so any http(s) host will do and redirects are followed.
 */
export async function download(ctx: Context, url: string, kind: MediaKind = 'image', fromApi = false): Promise<Image> {
  const max = MAX_SIZE[kind]
  const target = fromApi ? fileUrl(url) : mediaUrl(url)
  const timeout = kind === 'video' ? 120_000 : 30_000
  const response = await ctx.http.fetch(target.href, {
    redirect: fromApi ? 'follow' : 'error', credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(timeout),
  }, { timeout, proxyAgent: '' })
  const length = response.headers.get('content-length')
  if (!response.ok || response.redirected && !fromApi || length !== null && Number(length) > max || !response.body) {
    await response.body?.cancel()
    throw new Error(`${kind} download was refused or exceeds ${max / 1024 / 1024} MB`)
  }
  const reader = response.body.getReader(), chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > max) throw new Error(`the ${kind} is over ${max / 1024 / 1024} MB`)
      chunks.push(value)
    }
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  } finally { reader.releaseLock() }
  const data = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.byteLength }
  const type = kind === 'video' ? videoType(data) : imageType(data)
  if (!type) throw new Error(`the response is not a supported ${kind}`)
  return { data: data.buffer, type }
}
