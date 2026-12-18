// React and the SDK are provided by the host's import map; no separate frontend build.
import { createContext, createElement as h, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { SchemaForm, usePluginContext, usePluginStatus } from '@luckylillia-dev/plugin-sdk/webui'

const endpoint = '/api/aiimgdetector/synthid'
const testEndpoint = '/api/aiimgdetector/test'
const states = new Set(['logged-out', 'opening', 'awaiting-login', 'capturing', 'ready', 'error'])
const credentialKeys = ['refreshToken']
const SynthIdEditorContext = createContext(null)
const emptyCredentials = value => credentialKeys.every(key => !String(value?.[key] ?? '').trim())
const isSecretMask = value => typeof value === 'string' && (value === '********' || value.startsWith('********#'))
const line = { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }
const muted = { fontSize: 13, lineHeight: 1.6, margin: 0, overflowWrap: 'anywhere', minWidth: 0 }
const errorStyle = { ...muted, color: 'rgb(239 68 68)' }
const successStyle = { ...muted, color: 'rgb(22 163 74)' }
const gridCol = { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', minWidth: 0 }
const nowrapBtn = { flexShrink: 0, whiteSpace: 'nowrap' }
const testMethods = [
  { id: 'provenance', title: 'OpenAI 水印检测', supportsVideo: true },
  { id: 'synthid', title: 'SynthID 检测', supportsVideo: true },
  { id: 'vision', title: '多模态模型判断', supportsVideo: false },
]

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatLatency(ms) {
  if (!Number.isFinite(ms) || ms < 0) return ''
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} 秒` : `${Math.round(ms)} 毫秒`
}

function isVideoFile(file) {
  if (!file) return false
  if (typeof file.type === 'string' && file.type.startsWith('video/')) return true
  return /\.(?:mp4|m4v|mov|webm)$/i.test(file.name || '')
}

function methodSummary(method, value) {
  if (method === 'provenance') {
    const cfg = value?.provenance
    if (!cfg || typeof cfg !== 'object') return '上方未启用（将自动选择 OpenAI 官方服务测试）'
    return cfg.ai ? `当前选择：${cfg.ai}` : '当前选择：自动选择 OpenAI 官方服务'
  }
  if (method === 'synthid') {
    const cfg = value?.synthid
    if (!cfg || typeof cfg !== 'object') return '上方未启用（将使用已保存凭证或登录会话测试）'
    const token = String(cfg.credentials?.refreshToken ?? '').trim()
    const source = token && !isSecretMask(token) ? '使用当前填写的新凭证' : '使用已保存凭证或登录会话'
    const seconds = Number.isFinite(cfg.timeout) ? `${Math.round(cfg.timeout / 1000)} 秒` : '30 秒'
    return `超时 ${seconds} · ${source}`
  }
  const cfg = value?.vision
  if (!cfg || typeof cfg !== 'object') return '上方未启用（将使用默认 AI 服务和模型测试）'
  return `服务：${cfg.ai || '默认'} · 模型：${cfg.model || '默认'}`
}

function methodPayload(method, value) {
  if (method === 'provenance') {
    const cfg = value?.provenance
    return { ai: cfg && typeof cfg === 'object' && typeof cfg.ai === 'string' ? cfg.ai : '' }
  }
  if (method === 'synthid') {
    const cfg = value?.synthid
    if (!cfg || typeof cfg !== 'object') return {}
    const payload = {}
    if (Number.isFinite(cfg.timeout)) payload.timeout = cfg.timeout
    const token = String(cfg.credentials?.refreshToken ?? '').trim()
    if (token && !isSecretMask(token)) payload.refreshToken = token
    return payload
  }
  const cfg = value?.vision
  if (!cfg || typeof cfg !== 'object') return { ai: '', model: '' }
  return {
    ai: typeof cfg.ai === 'string' ? cfg.ai : '',
    model: typeof cfg.model === 'string' ? cfg.model : '',
  }
}

function inactiveMessage(plugin, action = '登录 SynthID') {
  if (!plugin) return '正在读取插件状态…'
  if (plugin.disabled) return `启用 AI 图片检测插件后即可${action}。`
  if (plugin.state === 'loading') return `插件正在启动，稍后即可${action}。`
  if (plugin.state === 'pending') return '插件正在等待依赖服务，请先启用所需服务。'
  if (plugin.state === 'failed') return '插件启动失败，请在插件列表查看错误并重新加载。'
  return '插件尚未运行，请在插件列表检查状态。'
}

function accountTitle(status, hasCredentials = false) {
  if (!status) return '正在读取登录状态…'
  switch (status.state) {
    case 'ready': return status.account ? `已登录 · ${status.account}` : '已登录'
    case 'opening': return '正在打开登录浏览器…'
    case 'awaiting-login': return '等待你在浏览器中完成登录'
    case 'capturing': return '已登录，正在获取检测凭证…'
    case 'error': return status.account ? '已登录，凭证获取失败' : '登录需要处理'
    default: return hasCredentials ? '已配置手动凭证（无需浏览器登录）' : '尚未登录'
  }
}

function SynthIdAccount({ credentials, onCredentials }) {
  const ctx = usePluginContext()
  const plugin = usePluginStatus()
  const active = !!plugin && !plugin.disabled && plugin.state === 'active'
  const [status, setStatus] = useState(null)
  const [request, setRequest] = useState(null)
  const [error, setError] = useState('')
  const [filled, setFilled] = useState(false)
  const controller = useRef(null)
  const latest = useRef({ credentials, onCredentials })
  latest.current = { credentials, onCredentials }
  // Only an initially blank form can restore a saved session automatically.
  // Once credentials are edited or filled, later polls must not replace them.
  const restoreAllowed = useRef(emptyCredentials(credentials))
  if (!emptyCredentials(credentials)) restoreAllowed.current = false
  const loginAttempt = useRef(null)
  const lastAppliedRevision = useRef(null)
  const currentStatus = useRef(null)

  useEffect(() => {
    setStatus(null)
    setError('')
    setRequest(null)
    if (!active) return

    // Each request schedules the next poll after it settles. Actions use the same
    // lock, so an old status response cannot overwrite a login/cancel/logout result.
    let disposed = false
    let pending = false
    let timer
    const fillCredentials = async next => {
      const revision = next.credentialRevision
      if (next.state !== 'ready' || typeof revision !== 'string' || !revision || revision === lastAppliedRevision.current) return
      const fromLogin = loginAttempt.current && revision !== loginAttempt.current.previousRevision
      const fromRestore = restoreAllowed.current && emptyCredentials(latest.current.credentials)
      if (!fromLogin && !fromRestore) return
      setRequest('credentials')
      const result = await ctx.api(`${endpoint}/credentials`, { method: 'POST', body: { revision } })
      if (disposed) return
      if (result?.revision !== revision || !credentialKeys.every(key => typeof result.credentials?.[key] === 'string' && result.credentials[key].trim())) {
        throw new Error('未能取得完整登录凭证，请重新登录 SynthID。')
      }
      // An edit made while restoring was in flight wins over the old session.
      if (!fromLogin && (!restoreAllowed.current || !emptyCredentials(latest.current.credentials))) return
      restoreAllowed.current = false
      loginAttempt.current = null
      lastAppliedRevision.current = revision
      latest.current.onCredentials(Object.fromEntries(credentialKeys.map(key => [key, result.credentials[key]])))
      setFilled(true)
    }
    const run = async action => {
      if (disposed || pending) return
      pending = true
      clearTimeout(timer)
      if (action === 'login') {
        loginAttempt.current = { previousRevision: currentStatus.current?.credentialRevision }
        restoreAllowed.current = false
        setFilled(false)
      } else if (action === 'cancel' || action === 'logout') {
        loginAttempt.current = null
        restoreAllowed.current = false
      }
      setRequest(action)
      try {
        const next = await ctx.api(`${endpoint}/${action}`, action === 'status' ? undefined : { method: 'POST' })
        if (disposed) return
        if (!next || !states.has(next.state)) throw new Error('登录服务返回了无法识别的状态，请重新加载插件。')
        const safeStatus = {
          state: next.state,
          account: typeof next.account === 'string' ? next.account : undefined,
          message: typeof next.message === 'string' ? next.message : undefined,
          credentialRevision: typeof next.credentialRevision === 'string' ? next.credentialRevision : undefined,
        }
        currentStatus.current = safeStatus
        setStatus(safeStatus)
        if (next.state === 'error') loginAttempt.current = null
        await fillCredentials(safeStatus)
        if (disposed) return
        setError('')
      } catch (failure) {
        if (!disposed) setError(failure instanceof Error ? failure.message : '请求失败，请稍后重试。')
      } finally {
        pending = false
        if (!disposed) {
          setRequest(null)
          timer = setTimeout(() => { void run('status') }, 5000)
        }
      }
    }
    const current = { run }
    controller.current = current
    void run('status')
    return () => {
      disposed = true
      clearTimeout(timer)
      loginAttempt.current = null
      if (controller.current === current) controller.current = null
    }
  }, [ctx, active])

  const act = action => { void controller.current?.run(action) }
  const hasCredentials = !emptyCredentials(credentials)
  const loggingIn = ['opening', 'awaiting-login', 'capturing'].includes(status?.state)
  const busy = !!request
  const operationLabel = request === 'login' ? '正在启动登录…'
    : request === 'cancel' ? '正在取消登录…'
      : request === 'logout' ? '正在清除会话…'
        : request === 'credentials' ? '正在填入凭证…' : ''

  return h('section', { className: 'bg-theme-item', 'aria-label': 'SynthID 浏览器登录',
    style: { ...gridCol, padding: 'clamp(12px, 3.5vw, 16px)', borderRadius: 12, gap: 10 } },
    h('div', { style: { ...line, justifyContent: 'space-between' } },
      h('span', { className: 'text-sm font-medium text-theme', style: { flexShrink: 0 } }, 'SynthID 浏览器登录'),
      active && h('span', {
        className: status?.state === 'logged-out' && hasCredentials && !operationLabel && !error ? undefined : 'text-theme-secondary',
        role: 'status',
        'aria-live': 'polite',
        style: status?.state === 'logged-out' && hasCredentials && !operationLabel && !error ? successStyle : muted,
      }, operationLabel || (error ? '暂时无法连接登录服务' : accountTitle(status, hasCredentials))),
    ),
    h('p', { className: 'text-theme-muted', style: muted },
      '登录浏览器和检测请求自动使用 Bot「代理」插件的设置。'),
    !active
      ? h('p', { className: 'text-theme-muted', style: muted }, inactiveMessage(plugin))
      : h('div', { style: { ...gridCol, gap: 10 } },
        status?.message && !error && h('p', { className: 'text-theme-secondary',
          style: status.state === 'error' ? errorStyle : muted }, status.message),
        error && h('p', { role: 'alert', style: errorStyle }, error),
        status?.state === 'logged-out' && hasCredentials && !error && h('p', { className: 'text-theme-secondary', style: muted },
          '下方已填写登录凭据（refresh_token），检测将直接使用该凭据，无需再通过浏览器登录。'),
        h('p', { className: 'text-theme-muted', style: muted },
          '完成 Google 登录后，插件会读取登录凭据并填入下方。检测通过 HTTP 完成，无需上传测试图片或保留浏览器窗口。也可直接填写自己的 refresh_token。'),
        filled && h('p', { className: 'text-theme-secondary', role: 'status', style: muted },
          '凭证已自动填入，请点击弹窗底部「保存」。'),
        status?.state === 'ready' && h('p', { className: 'text-theme-muted', style: muted },
          '取得登录凭据后会关闭登录窗口，后续检测通过 HTTP 完成。清除浏览器会话不会删除下方已保存的凭证。'),
        h('div', { style: line },
          !error && status && !loggingIn && h('button', {
            type: 'button', className: 'btn-primary', style: nowrapBtn, disabled: busy, onClick: () => act('login'),
          }, request === 'login' ? '正在启动登录…' : status.account ? '重新获取凭证' : status.state === 'error' ? '重新登录 SynthID' : '登录 SynthID'),
          !error && loggingIn && h('button', {
            type: 'button', className: 'btn-glass', style: nowrapBtn, disabled: busy, onClick: () => act('cancel'),
          }, request === 'cancel' ? '正在取消…' : '取消登录'),
          !error && !loggingIn && (status?.state === 'ready' || status?.account) && h('button', {
            type: 'button', className: 'btn-glass', style: nowrapBtn, disabled: busy, onClick: () => act('logout'),
          }, request === 'logout' ? '正在清除…' : '清除浏览器会话'),
          error && h('button', { type: 'button', className: 'btn-glass', style: nowrapBtn, disabled: busy, onClick: () => act('status') },
            busy ? '正在重试…' : '重试'),
        ),
      ),
  )
}

function CredentialHelp() {
  const code = text => h('code', { style: { fontSize: 'inherit', overflowWrap: 'anywhere' } }, text)
  return h('section', { className: 'bg-theme-item', 'aria-label': 'SynthID 手动凭证说明',
    style: { ...gridCol, padding: 'clamp(12px, 3.5vw, 16px)', borderRadius: 12, gap: 10 } },
    h('p', { className: 'text-theme-secondary', style: muted },
      '只需填写登录凭据 refresh_token。插件会为每张图片生成新的上传标识和校验凭据，通过 HTTP 检测。可用登录按钮自动填写，也可从自己的浏览器复制；填写或修改后点击底部「保存」。'),
    h('details', { style: { minWidth: 0 } },
      h('summary', { className: 'text-sm font-medium text-theme', style: { cursor: 'pointer' } }, '如何获取凭证（在自己的浏览器中操作）'),
      h('ol', { className: 'text-theme-secondary', style: { ...muted, ...gridCol, marginTop: 12, paddingLeft: 22, listStyle: 'decimal', gap: 10 } },
        h('li', null, '用 Chrome 或 Edge 打开 ',
          h('a', { href: 'https://synthid.com/image-detection', target: '_blank', rel: 'noopener noreferrer', style: { textDecoration: 'underline', overflowWrap: 'anywhere' } }, 'synthid.com/image-detection'),
          '，完成 Google 登录与首次使用提示。'),
        h('li', null, '获取「登录凭据」：切到 Application（应用）→ IndexedDB → ', code('firebaseLocalStorageDb'), ' → ', code('firebaseLocalStorage'),
          '，展开当前账号的 ', code('firebase:authUser:…'), ' 记录，在 value 中复制 ', code('stsTokenManager.refreshToken'),
          ' 的完整值，不带外围引号。没有该数据库时，确认已登录，再刷新开发者工具中的数据。'),
      ),
      h('p', { className: 'text-theme-muted', style: { ...muted, marginTop: 12 } },
        '无需复制上传标识或网页校验请求头。旧版本保存的这两项不再用于检测。遇到服务拒绝可稍后重试；只有提示登录失效时才需要更新登录凭据。'),
      h('p', { className: 'text-theme-muted', style: { ...muted, marginTop: 8 } },
        '这些内容可以代表你的登录身份，请勿发送给他人或放进截图。保存后界面会遮罩显示；Bot 配置文件仍需妥善保管。'),
    ),
  )
}

function SecondsInput({ value, onChange, meta, error }) {
  return h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'nowrap' } },
    h('input', {
      type: 'number', className: 'input-field', style: { flex: 1, minWidth: 0 },
      'aria-label': '检测超时（秒）', 'aria-invalid': !!error,
      min: meta.min / 1000, max: meta.max / 1000, step: 'any',
      value: value === undefined ? '' : value / 1000,
      onChange: event => onChange(event.target.value === '' ? undefined : Math.round(Number(event.target.value) * 1000)),
    }),
    h('span', { className: 'text-theme-secondary', style: { flexShrink: 0, whiteSpace: 'nowrap' } }, '秒'),
  )
}

function SynthIdFields({ value, onChange }) {
  const editor = useContext(SynthIdEditorContext)
  const current = { ...value, credentials: value?.credentials && typeof value.credentials === 'object' ? value.credentials : {} }
  const latest = useRef({ value: current, onChange })
  latest.current = { value: current, onChange }
  if (!editor) return null
  const credentialErrors = Object.fromEntries(Object.entries(editor.errors)
    .filter(([path]) => path.startsWith('synthid.credentials.'))
    .map(([path, message]) => [path.slice('synthid.credentials.'.length), message]))
  const synthidErrors = Object.fromEntries(Object.entries(editor.errors)
    .filter(([path]) => path.startsWith('synthid.'))
    .map(([path, message]) => [path.slice('synthid.'.length), message]))
  const updateCredentials = credentials => latest.current.onChange({ ...latest.current.value, credentials })
  return h('section', { 'aria-label': 'SynthID 检测设置',
    className: 'rounded-xl border border-theme-divider', style: { ...gridCol, padding: 'clamp(12px, 3.5vw, 16px)', gap: 16 } },
    h(SynthIdAccount, { credentials: current.credentials, onCredentials: updateCredentials }),
    h(CredentialHelp),
    synthidErrors.credentials && h('p', { style: errorStyle, role: 'alert' }, synthidErrors.credentials),
    h(SchemaForm, { schema: editor.credentialsSchema, value: current.credentials, onChange: updateCredentials,
      errors: credentialErrors, fields: credentialKeys }),
    h(SchemaForm, { schema: editor.synthidSchema, value: current, onChange, errors: synthidErrors, fields: ['timeout'] }),
  )
}

function DetectionTester({ value }) {
  const ctx = usePluginContext()
  const plugin = usePluginStatus()
  const active = !!plugin && !plugin.disabled && plugin.state === 'active'
  const inputRef = useRef(null)
  const generation = useRef(0)
  const latestValue = useRef(value)
  latestValue.current = value

  const [file, setFile] = useState(null)
  const [previewUrl, setPreviewUrl] = useState('')
  const [running, setRunning] = useState({ provenance: false, synthid: false, vision: false })
  const [results, setResults] = useState({})
  const [fileError, setFileError] = useState('')

  const video = isVideoFile(file)
  const anyRunning = running.provenance || running.synthid || running.vision

  useEffect(() => {
    if (!file || isVideoFile(file)) {
      setPreviewUrl('')
      return
    }
    const url = URL.createObjectURL(file)
    setPreviewUrl(url)
    return () => URL.revokeObjectURL(url)
  }, [file])

  useEffect(() => () => { generation.current++ }, [])

  const selectFile = next => {
    generation.current++
    setResults({})
    setRunning({ provenance: false, synthid: false, vision: false })
    if (!next) {
      setFile(null)
      setFileError('')
      return
    }
    const max = isVideoFile(next) ? 100 * 1024 * 1024 : 20 * 1024 * 1024
    if (next.size > max) {
      setFile(null)
      setFileError(isVideoFile(next) ? '视频超过 100 MB，无法测试。' : '图片超过 20 MB，无法测试。')
      return
    }
    setFileError('')
    setFile(next)
  }

  const runMethod = async method => {
    if (!active) return
    const currentGen = generation.current
    if (method === 'vision' && video) {
      setResults(prev => ({ ...prev, vision: { ok: false, summary: '多模态模型仅支持图片，不支持视频。' } }))
      return
    }
    setRunning(prev => ({ ...prev, [method]: true }))
    const form = new FormData()
    form.append('method', method)
    if (file) form.append('file', file, file.name)
    else form.append('sample', '1')
    form.append('config', JSON.stringify(methodPayload(method, latestValue.current)))
    try {
      const data = await ctx.api(testEndpoint, { method: 'POST', body: form })
      if (generation.current !== currentGen) return
      setResults(prev => ({
        ...prev,
        [method]: {
          ok: data?.ok === true,
          summary: typeof data?.summary === 'string' ? data.summary : '检测服务返回了无法识别的结果。',
          details: Array.isArray(data?.details) ? data.details.map(String) : [],
          latency: typeof data?.latency === 'number' ? data.latency : undefined,
        },
      }))
    } catch (failure) {
      if (generation.current !== currentGen) return
      setResults(prev => ({
        ...prev,
        [method]: {
          ok: false,
          summary: failure instanceof Error ? failure.message : '测试请求失败，请稍后重试。',
        },
      }))
    } finally {
      if (generation.current === currentGen) {
        setRunning(prev => ({ ...prev, [method]: false }))
      }
    }
  }

  const runAll = () => {
    if (!active) return
    for (const item of testMethods) {
      if (!running[item.id]) void runMethod(item.id)
    }
  }

  return h('section', {
    'aria-label': '测试检测',
    className: 'rounded-xl border border-theme-divider',
    style: { ...gridCol, padding: 'clamp(12px, 3.5vw, 16px)', gap: 14 },
  },
    h('div', { style: { ...line, justifyContent: 'space-between' } },
      h('span', { className: 'text-sm font-medium text-theme', style: { flexShrink: 0 } }, '测试检测'),
      active && h('button', {
        type: 'button',
        className: 'btn-primary',
        style: nowrapBtn,
        disabled: anyRunning,
        onClick: runAll,
      }, anyRunning ? '测试中…' : '全部测试'),
    ),
    h('p', { className: 'text-theme-muted', style: muted },
      '使用上方当前配置分别测试三种检测方式，无需先保存。可上传本地图片或视频，也可直接用内置示例图测试。'),
    !active
      ? h('p', { className: 'text-theme-muted', style: muted }, inactiveMessage(plugin, '测试检测'))
      : h('div', { style: { ...gridCol, gap: 12 } },
        h('div', {
          className: 'bg-theme-item',
          style: { ...gridCol, padding: 'clamp(10px, 3vw, 14px)', borderRadius: 10, gap: 10 },
        },
          h('input', {
            ref: inputRef,
            type: 'file',
            accept: 'image/*,video/mp4,video/quicktime,video/webm',
            style: { display: 'none' },
            onChange: event => {
              const picked = event.target.files?.[0] || null
              event.target.value = ''
              if (picked) selectFile(picked)
            },
          }),
          h('div', { style: line },
            h('button', {
              type: 'button',
              className: 'btn-glass',
              style: nowrapBtn,
              disabled: anyRunning,
              onClick: () => inputRef.current?.click(),
            }, file ? '更换图片或视频' : '选择图片或视频'),
            file && h('button', {
              type: 'button',
              className: 'btn-glass',
              style: nowrapBtn,
              disabled: anyRunning,
              onClick: () => selectFile(null),
            }, '改用内置示例图'),
          ),
          file
            ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 } },
              previewUrl && h('img', {
                src: previewUrl,
                alt: '测试图片预览',
                style: { width: 44, height: 44, objectFit: 'cover', borderRadius: 8, flexShrink: 0 },
              }),
              h('p', { className: 'text-theme-secondary', style: muted },
                `${video ? '[视频] ' : ''}${file.name} · ${formatBytes(file.size)}`),
            )
            : h('p', { className: 'text-theme-secondary', style: muted },
              '当前素材：内置示例图（synthid-login-check.jpg，OpenAI 水印样本）'),
          fileError && h('p', { role: 'alert', style: errorStyle }, fileError),
        ),
        ...testMethods.map(item => {
          const busy = running[item.id]
          const res = results[item.id]
          const unsupportedVideo = video && !item.supportsVideo
          return h('div', {
            key: item.id,
            className: 'bg-theme-item',
            style: { ...gridCol, padding: 'clamp(10px, 3vw, 14px)', borderRadius: 10, gap: 8 },
          },
            h('div', { style: { ...line, justifyContent: 'space-between' } },
              h('div', { style: { ...gridCol, gap: 2, flex: '1 1 180px' } },
                h('span', { className: 'text-sm font-medium text-theme' }, item.title),
                h('span', { className: 'text-theme-muted', style: { ...muted, fontSize: 12 } },
                  unsupportedVideo ? '仅支持图片，不支持当前视频文件' : methodSummary(item.id, value)),
              ),
              h('button', {
                type: 'button',
                className: 'btn-glass',
                style: nowrapBtn,
                disabled: busy || unsupportedVideo,
                onClick: () => { void runMethod(item.id) },
              }, busy ? '检测中…' : '测试'),
            ),
            res && h('div', {
              role: res.ok ? 'status' : 'alert',
              style: { ...gridCol, gap: 4, paddingTop: 6, borderTop: '1px solid var(--theme-divider, rgba(128,128,128,0.2))' },
            },
              h('p', { style: res.ok ? successStyle : errorStyle },
                `${res.ok ? '检测完成' : '检测失败'}${res.latency !== undefined ? ` · ${formatLatency(res.latency)}` : ''}`),
              h('p', { className: res.ok ? 'text-theme' : undefined, style: res.ok ? muted : errorStyle }, res.summary),
              res.details?.length > 0 && h('ul', {
                className: 'text-theme-secondary',
                style: { ...muted, ...gridCol, paddingLeft: 18, listStyle: 'disc', gap: 2 },
              }, ...res.details.map((detail, index) => h('li', { key: index }, detail))),
            ),
          )
        }),
      ),
  )
}

function DetectorEditor({ value, onChange, schema, errors = {} }) {
  // The host owns the SynthID switch. Its object branch renders the login and
  // credential fields together, while all changes still use the outer save.
  const schemas = useMemo(() => {
    const copy = structuredClone(schema)
    const refs = copy?.refs
    const synthid = refs?.[refs[copy.uid]?.dict?.synthid]
    let synthidSchema
    let credentialsSchema
    for (const branch of synthid?.list ?? []) {
      const node = refs[branch]
      if (node?.type !== 'object') continue
      node.meta = { ...node.meta, role: 'aiimgdetector-synthid' }
      synthidSchema = { uid: branch, refs }
      const credentialNode = refs[node.dict?.credentials]
      const credentialUid = credentialNode?.type === 'object' ? node.dict.credentials
        : credentialNode?.list?.find(uid => refs[uid]?.type === 'object')
      if (credentialUid !== undefined) credentialsSchema = { uid: credentialUid, refs }
      const timeout = refs[node.dict?.timeout]
      if (timeout) timeout.meta = { ...timeout.meta, role: 'aiimgdetector-seconds' }
    }
    return { editorSchema: copy, synthidSchema, credentialsSchema }
  }, [schema])
  const { '': rootError, ...fieldErrors } = errors
  const form = fields => h(SchemaForm, { schema: schemas.editorSchema, value, onChange, errors: fieldErrors, fields })
  return h(SynthIdEditorContext.Provider, { value: { ...schemas, errors: fieldErrors } },
    h('div', { style: { ...gridCol, gap: 20 } },
      rootError && h('p', { style: errorStyle, role: 'alert' }, rootError),
      form(['trigger', 'cooldown', 'provenance', 'synthid', 'vision']),
      h(DetectionTester, { value }),
    ),
  )
}

export default function apply(ctx) {
  ctx.field('aiimgdetector-synthid', SynthIdFields)
  ctx.field('aiimgdetector-seconds', SecondsInput)
  ctx.config(DetectorEditor)
}
