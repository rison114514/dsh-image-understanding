const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { spawn } = require('node:child_process')

function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf-8'))
    return {
      api_key: raw.api_key ?? '',
      model: raw.model ?? 'qwen-vl-plus',
      base_url: raw.base_url ?? 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      timeout: raw.timeout ?? 20,
    }
  } catch {
    return { api_key: '', model: 'qwen-vl-plus', base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1', timeout: 20 }
  }
}

const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp',
}
const MAX_BYTES = 10 * 1024 * 1024
const SVG_MAX_BYTES = 6 * 1024 * 1024
const rand = () => Math.random().toString(36).slice(2, 8)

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
    throw new Error('未配置百炼 API Key：请在插件目录 config.json 的 api_key 字段填入阿里云百炼 Key')
  }
  const body = {
    model: cfg.model,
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
    ? AbortSignal.any([signal, AbortSignal.timeout(cfg.timeout * 1000)].filter(Boolean))
    : signal
  const res = await fetch(`${cfg.base_url.replace(/\/$/, '')}/chat/completions`, {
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

// ===== SVG 栅格化（移植自旧 deepseek-vision）=====
// dsh 附件通道的 ImageMediaType 不含 svg，故 web 拖放的 SVG 会在入库校验阶段被拒、
// 根本不会以 ImageBlock 进消息流。本插件仅在「显式 tool 按路径传入 SVG」时做栅格化，
// 对应旧版「提取 SVG 路径 -> 渲染 -> qwen-vl」的主路径。
function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ].filter(Boolean)
  for (const c of candidates) {
    if (fs.existsSync(c)) return c
  }
  for (const b of ['google-chrome', 'chromium', 'chromium-browser', 'google-chrome-stable']) {
    try {
      const p = require('child_process').execSync(`command -v ${b}`, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
      if (p) return p
    } catch { /* ignore */ }
  }
  return undefined
}

function parseSvgSize(svg) {
  const vb = svg.match(/viewBox\s*=\s*["']\s*[\d.+-]+\s+[\d.+-]+\s+([\d.+-]+)\s+([\d.+-]+)/i)
  if (vb) return { w: parseFloat(vb[1]), h: parseFloat(vb[2]) }
  const w = svg.match(/\bwidth\s*=\s*["']\s*([\d.]+)/i)
  const h = svg.match(/\bheight\s*=\s*["']\s*([\d.]+)/i)
  if (w && h) return { w: parseFloat(w[1]), h: parseFloat(h[1]) }
  if (w) return { w: parseFloat(w[1]), h: parseFloat(w[1]) }
  return undefined
}

// 长边 4096px，按 viewBox/宽高比推导尺寸；返回由大到小的候选尺寸列表
function computeSvgSizes(svg) {
  const LONG = 4096
  const s = parseSvgSize(svg)
  const aspect = s && s.w > 0 && s.h > 0 ? s.w / s.h : 1
  const push = (longSide, acc) => {
    let w, h
    if (aspect >= 1) { w = longSide; h = Math.max(1, Math.round(longSide / aspect)) }
    else { h = longSide; w = Math.max(1, Math.round(longSide * aspect)) }
    acc.push({ w, h })
  }
  const out = []
  push(LONG, out); push(2048, out); push(1024, out)
  return out
}

async function chromeShot(svgPath, outPng, w, h, signal) {
  const chrome = findChrome()
  if (!chrome) throw new Error('no chrome')
  const wrapper = path.join(os.tmpdir(), `dsh_svgw_${Date.now()}_${rand()}.html`)
  const html = `<!doctype html><html><head><meta charset="utf-8">` +
    `<style>html,body{margin:0;padding:0;background:#fff;overflow:hidden}</style></head>` +
    `<body><img src="file://${svgPath}" style="display:block;width:${w}px;height:${h}px"></body></html>`
  fs.writeFileSync(wrapper, html)
  try {
    await new Promise((resolve, reject) => {
      const args = [
        '--headless', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
        '--force-device-scale-factor=1', `--window-size=${w},${h}`,
        `--screenshot=${outPng}`, `file://${wrapper}`,
      ]
      const cp = spawn(chrome, args, { signal, stdio: ['ignore', 'ignore', 'ignore'] })
      cp.on('error', reject)
      cp.on('close', (code) => resolve(code))
    })
  } finally {
    try { fs.unlinkSync(wrapper) } catch { /* ignore */ }
  }
}

async function qlShot(svgPath, outDir, size, signal) {
  await new Promise((resolve, reject) => {
    const cp = spawn('qlmanage', ['-t', '-s', String(size), '-o', outDir, svgPath], { signal, stdio: ['ignore', 'ignore', 'ignore'] })
    cp.on('error', reject)
    cp.on('close', (code) => resolve(code))
  })
}

function safeUnlink(p) { try { if (p) fs.unlinkSync(p) } catch { /* ignore */ } }
function safeRmDir(d) { try { if (d) fs.rmSync(d, { recursive: true, force: true }) } catch { /* ignore */ } }

function makeCtrl(signal, ms) {
  const parts = [signal, AbortSignal.timeout(ms)].filter(Boolean)
  return (typeof AbortSignal.any === 'function') ? AbortSignal.any(parts) : (signal || AbortSignal.timeout(ms))
}

// 输入：.svg 绝对路径 / svg 文本 / data:image/svg+xml...；输出：PNG Buffer
async function rasterizeSvg(svgInput, signal) {
  const ctrl = makeCtrl(signal, 30000)
  let svgPath = null
  let svgText = null
  if (typeof svgInput === 'string') {
    if (svgInput.startsWith('data:')) {
      const m = svgInput.match(/^data:image\/svg\+xml(?:;base64)?,(.*)$/is)
      if (m) {
        const body = m[1]
        svgText = svgInput.includes(';base64,') ? Buffer.from(body, 'base64').toString('utf8') : decodeURIComponent(body)
      }
    } else if (svgInput.trim().startsWith('<svg')) {
      svgText = svgInput
    } else if (fs.existsSync(svgInput) && /\.svg$/i.test(svgInput)) {
      svgPath = svgInput
      svgText = fs.readFileSync(svgPath, 'utf8')
    }
  }
  if (!svgText && !svgPath) throw new Error('无法解析 SVG 输入（需 .svg 路径 / svg 文本 / data URL）')
  if (!svgPath) {
    svgPath = path.join(os.tmpdir(), `dsh_svg_${Date.now()}_${rand()}.svg`)
    fs.writeFileSync(svgPath, svgText)
  }

  const svgForSize = svgText || (fs.existsSync(svgPath) ? fs.readFileSync(svgPath, 'utf8') : '')
  const sizes = computeSvgSizes(svgForSize)
  const outPng = path.join(os.tmpdir(), `dsh_svg_${Date.now()}_${rand()}.png`)
  let lastBuf = null
  let lastErr = null

  // 1) Chrome headless：逐档尝试，命中即返回（<=6MB 优先）
  for (const { w, h } of sizes) {
    try {
      if (!findChrome()) break
      await chromeShot(svgPath, outPng, w, h, ctrl)
      if (fs.existsSync(outPng) && fs.statSync(outPng).size > 0) {
        const buf = fs.readFileSync(outPng)
        lastBuf = buf
        if (buf.length <= SVG_MAX_BYTES) { safeUnlink(svgPath); safeUnlink(outPng); return buf }
      }
    } catch (e) { lastErr = e }
  }

  // 2) qlmanage 兜底（macOS 内置）
  let qlDir = null
  try {
    qlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh_ql_'))
    await qlShot(svgPath, qlDir, 2048, ctrl)
    const qlOut = path.join(qlDir, path.basename(svgPath).replace(/\.svg$/i, '.png'))
    if (fs.existsSync(qlOut) && fs.statSync(qlOut).size > 0) {
      const buf = fs.readFileSync(qlOut)
      safeUnlink(svgPath); safeUnlink(outPng); safeRmDir(qlDir)
      return buf
    }
  } catch (e) { lastErr = e }

  safeUnlink(svgPath); safeUnlink(outPng); safeRmDir(qlDir)
  if (lastBuf) return lastBuf
  throw new Error('SVG 栅格化失败：' + (lastErr && lastErr.message ? lastErr.message : 'no rasterizer (Chrome/qlmanage) available'))
}

// 把一条消息里的 image block 替换为 qwen-vl 文字描述（含 SVG 兜底栅格化）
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
      let dataUrl
      if (stored.ref && stored.ref.mediaType === 'image/svg+xml') {
        const tmp = path.join(os.tmpdir(), `dsh_svg_${Date.now()}_${rand()}.svg`)
        fs.writeFileSync(tmp, Buffer.from(stored.data))
        try {
          const png = await rasterizeSvg(tmp, signal)
          dataUrl = `data:image/png;base64,${png.toString('base64')}`
        } finally { safeUnlink(tmp) }
      } else {
        const mime = (stored.ref && stored.ref.mediaType) || 'image/png'
        dataUrl = `data:${mime};base64,${Buffer.from(stored.data).toString('base64')}`
      }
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
  inject: ['tools', 'llm', 'attachments'],
  async apply(ctx) {
    const patched = installResolvePatch(ctx)
    console.log(`[image-understanding] resolveModelInfo patch: ${patched ? 'OK' : 'SKIPPED'}`)

    const { defineTool } = await import('@deepseek-ai/dsh-tools')

    // —— 保留显式 tool：手动给路径 / data URL 调用（支持 raster 与 SVG）——
    ctx.tools.register(defineTool({
      name: 'image_understanding',
      description:
        '识别并理解一张本地图片（PNG/JPG/WebP/GIF/BMP 或 SVG，或 data URL）的内容，通过阿里云百炼 qwen-vl 视觉模型将其转为文字描述。' +
        'SVG 会自动用 Chrome headless（无则回退 macOS qlmanage）栅格化为 PNG 后再识别。' +
        '当用户发送图片并要求描述、提取图中文字、分析截图、把表格/流程图转为 Markdown 时使用，使纯文本对话模型（如 DeepSeek）也能"看见"图片。',
      parameters: {
        image_path: { type: 'string', required: true, description: '图片的本地绝对路径或 data URL；SVG 同样支持（.svg 路径或 image/svg+xml data URL）' },
        prompt: { type: 'string', description: '针对图片的具体指令，如"提取表格内容并转为 Markdown"；省略时使用默认描述指令' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      async execute(args, exec) {
        // SVG 路径 / data URL 走栅格化；其余直接 base64
        const isSvg = /\.svg$/i.test(args.image_path) || args.image_path.startsWith('data:image/svg+xml')
        const dataUrl = isSvg
          ? `data:image/png;base64,${(await rasterizeSvg(args.image_path, exec.signal)).toString('base64')}`
          : toDataUrl(args.image_path)
        return await callVision(dataUrl, args.prompt, exec.signal)
      },
    }))

    // —— pre-step 劫持：拖图即用（仅针对被模拟的纯文本模型）——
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
