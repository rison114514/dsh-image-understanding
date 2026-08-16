const fs = require('node:fs')
const path = require('node:path')
const z = require('@deepseek-ai/schemastery')
const { installSettingsSection, settingsNamespace } = require('@deepseek-ai/dsh-settings')

const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  webp: 'image/webp', gif: 'image/gif',
}
const MAX_BYTES = 10 * 1024 * 1024
const rand = () => Math.random().toString(36).slice(2, 8)

// 视觉后端默认配置（用户在 Web UI 设置 → 插件 → 插件配置 → image-understanding 中覆盖）
// 注意：api_key 不给默认空串——空默认会被密钥视图判定为「已设置」(set:true)，
// 与 web-search-deepseek 保持一致：secret 字段不写 default，未配置即 undefined。
const DEFAULTS = {
  model: 'qwen3-vl-flash',
  base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  timeout: 20,
}

// 配置 schema：api_key 标记为 secret，Web UI 会渲染成只写输入框，且永不在响应里回传明文
const ConfigSchema = z.object({
  api_key: z.string().role('secret').description('阿里云百炼 API Key（sk-...）'),
  model: z.string().default('qwen3-vl-flash').description('视觉模型 ID'),
  base_url: z.string().default('https://dashscope.aliyuncs.com/compatible-mode/v1').description('OpenAI 兼容接口地址'),
  timeout: z.number().step(1).min(1).max(300).default(20).description('单次调用超时（秒）'),
})

const NS = settingsNamespace('image-understanding')

// 运行时配置读取点：由 installSettingsSection 的 setSource 持续刷新为最新已保存值
let getConfig = () => DEFAULTS

function loadConfig() {
  return getConfig()
}

function toDataUrl(ref) {
  if (ref.startsWith('data:')) return ref
  if (!fs.existsSync(ref)) throw new Error(`image file not found: ${ref}`)
  if (fs.statSync(ref).size > MAX_BYTES) throw new Error('image too large (>10MB)')
  const ext = ref.split('.').pop()
  const mime = MIME[ext && ext.toLowerCase ? ext.toLowerCase() : ''] || 'image/png'
  const b64 = fs.readFileSync(ref).toString('base64')
  return `data:${mime};base64,${b64}`
}

// 共用：把一张图（data URL）交给百炼 qwen-vl 识别，返回文字描述
async function callVision(dataUrl, prompt, signal) {
  const cfg = loadConfig()
  if (!cfg.api_key) {
    throw new Error('未配置视觉模型 API Key：请在 DSH Web「设置 → 插件 → 插件配置 → image-understanding」中填写阿里云百炼 API Key')
  }
  const body = {
    model: cfg.model || 'qwen3-vl-flash',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: dataUrl } },
          { type: 'text', text: (prompt || '请详细描述这张图片的内容').slice(0, 2000) },
        ],
      },
    ],
    max_tokens: 1024,
  }
  const ctrl = (typeof AbortSignal.any === 'function')
    ? AbortSignal.any([signal, AbortSignal.timeout((cfg.timeout || 20) * 1000)].filter(Boolean))
    : signal
  const res = await fetch(`${(cfg.base_url || 'https://dashscope.aliyuncs.com/compatible-mode/v1').replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${cfg.api_key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: ctrl,
  })
  if (!res.ok) {
    throw new Error(`视觉模型返回 ${res.status}: ${await res.text().catch(() => '')}`)
  }
  const data = await res.json()
  const content =
    (data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || ''
  if (!content) throw new Error('视觉模型返回为空')
  return content
}

// 只模拟「原本就是纯文本、且属于 deepseek 系」的模型，避免误伤真·视觉模型
function shouldEmulate(provider, model, info) {
  const alreadyVision = !!info && Array.isArray(info.inputModalities) && info.inputModalities.includes('image')
  if (alreadyVision) return false
  const p = String(provider || '').toLowerCase()
  const m = String(model || '').toLowerCase()
  return p.includes('deepseek') || m.includes('deepseek')
}

// 包装 ctx.llm.resolveModelInfo：让被模拟的纯文本模型“声称”支持 image，
// 从而骗过 apiproxy 提交时在 admit() 里对 inputModalities 的硬性校验（Gate 1）。
// 真正的图像转文字发生在 pre-step（Gate 2），DeepSeek 全程只见纯文本。
function installResolvePatch(ctx) {
  const llm = ctx.llm
  if (!llm || typeof llm.resolveModelInfo !== 'function') return false
  if (llm.__imageUnderstandingPatched) return true
  const orig = llm.resolveModelInfo.bind(llm)
  const wrapped = async (provider, model, signal) => {
    const info = await orig(provider, model, signal)
    if (info && shouldEmulate(provider, model, info)) {
      const set = new Set(info.inputModalities || ['text'])
      set.add('image')
      return Object.assign({}, info, { inputModalities: Array.from(set) })
    }
    return info
  }
  try {
    Object.defineProperty(llm, '__imageUnderstandingPatched', { value: true, enumerable: false, configurable: true })
    llm.resolveModelInfo = wrapped
    return true
  } catch (e) {
    console.warn('[image-understanding] resolveModelInfo patch failed:', e && e.message ? e.message : e)
    return false
  }
}

// 从 pre-step 的 agent 上读取当前选中的模型（provider/model）
function currentModelOf(agent) {
  try {
    const session = agent && agent.session
    const header = session && typeof session.requestHeader === 'function' ? session.requestHeader() : undefined
    const cfg = header && header.config
    if (cfg && typeof cfg.model === 'string') return { provider: cfg.provider, model: cfg.model }
  } catch {
    /* ignore */
  }
  return undefined
}

// 把一条消息里的 image block 替换为 qwen-vl 文字描述（纯图片，无 SVG）
async function convertMessage(msg, attachments, signal) {
  if (!msg || !Array.isArray(msg.content)) return msg
  const newContent = []
  let touched = false
  for (const block of msg.content) {
    if (block.type !== 'image' || !block.attachment) {
      newContent.push(block)
      continue
    }
    touched = true
    try {
      const stored = await attachments.readImage(block.attachment, signal)
      const mime = (stored.ref && stored.ref.mediaType) || 'image/png'
      const dataUrl = `data:${mime};base64,${Buffer.from(stored.data).toString('base64')}`
      const desc = await callVision(dataUrl, undefined, signal)
      newContent.push({ type: 'text', text: `【图片识别】${desc}` })
    } catch (e) {
      const reason = e && e.message ? e.message : String(e)
      newContent.push({ type: 'text', text: `【图片识别失败】${reason}` })
    }
  }
  return touched ? Object.assign({}, msg, { content: newContent }) : msg
}

module.exports = {
  name: 'image-understanding-tool',
  inject: ['tools', 'llm', 'attachments', 'settings'],
  async apply(ctx) {
    const patched = installResolvePatch(ctx)
    console.log(`[image-understanding] resolveModelInfo patch: ${patched ? 'OK' : 'SKIPPED'}`)

    // 注册 Web UI 可编辑的配置项（设置 → 插件 → 插件配置 → image-understanding）
    installSettingsSection(ctx, NS, ConfigSchema, { ...DEFAULTS }, {
      setSource: (source) => { getConfig = source },
      onChange: () => {},
    })
    console.log('[image-understanding] settings section registered: image-understanding')

    // 关键：DSH Web「插件配置」tab 只渲染 exposedNamespaces() 白名单
    // （模型供应商 + 硬编码核心命名空间）。第三方 bundle 默认不在白名单内，
    // 必须把自己登记为一个“可配置 provider”才能让 settings.describe 暴露该命名空间，
    // 从而在前端显示卡片且可写。这不会污染模型选择器（listProviders 是独立的 adapters map）。
    try {
      ctx.llm.registerConfigurableProviders([{
        provider: 'image-understanding',
        displayName: '视觉后端 (qwen-vl)',
        settingsNs: 'image-understanding',
        settingsPath: [],
      }])
      console.log('[image-understanding] exposed to Web UI settings (configurable provider registered)')
    } catch (e) {
      console.warn('[image-understanding] failed to expose settings namespace:', e && e.message ? e.message : e)
    }

    const { defineTool } = await import('@deepseek-ai/dsh-tools')

    // 显式 tool：手动按图片路径 / data URL 调用
    ctx.tools.register(defineTool({
      name: 'image_understanding',
      description:
        '识别并理解一张本地图片（PNG/JPG/WebP/GIF 或 data URL）的内容，通过阿里云百炼 qwen-vl 视觉模型将其转为文字描述。' +
        '当用户发送图片并要求描述、提取图中文字、分析截图、把表格转为 Markdown 时使用，使纯文本对话模型（如 DeepSeek）也能"看见"图片。',
      parameters: {
        image_path: { type: 'string', required: true, description: '图片的本地绝对路径或 data URL' },
        prompt: { type: 'string', description: '针对图片的具体指令，如"提取表格内容并转为 Markdown"；省略时使用默认描述指令' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      async execute(args, exec) {
        const dataUrl = toDataUrl(args.image_path)
        return await callVision(dataUrl, args.prompt, exec.signal)
      },
    }))

    // pre-step 劫持：拖图即用（仅针对被模拟的纯文本模型）
    // agent/pre-step 是官方"进入 step 前拦截并改写 messages"的 seam。
    // 在 DeepSeek serialize 的 assertTextOnly 之前把 ImageBlock 换成 qwen-vl 文字描述，
    // 从而避免 UNSUPPORTED_CONTENT，实现纯文本模型也能"看见"上传图。
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      if (decision.kind === 'reject') return decision

      const sel = currentModelOf(payload.agent)
      // 非被模拟模型（真·视觉模型）的图片直接透传，走原生视觉链路；不做二次转换
      if (sel && !shouldEmulate(sel.provider, sel.model, undefined)) return decision

      const attachments = ctx.attachments
      if (!attachments || typeof attachments.readImage !== 'function') return decision

      const out = []
      for (const msg of decision.messages) {
        out.push(await convertMessage(msg, attachments, payload.signal))
      }
      return { kind: 'enter', messages: out }
    })
  },
}
