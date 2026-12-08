/**
 * 视觉预览：「录音转写」弹窗的文件导入区（拖拽 + 长音频）。
 *
 * 用法：node tests/preview-audio-import.mjs
 * 产物：browser-screenshots/preview-audio-import.html
 * 用 dsh-browser 打开该文件截图，核对拖拽区/已选卡片/进度位的排版。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const installedDir = path.join(os.homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', 'dsh-meeting-live')
const pluginDir = process.argv[2] ?? (fs.existsSync(path.join(repoRoot, 'src', 'lib', 'client.js')) ? path.join(repoRoot, 'src') : installedDir)
const clientFile = path.join(pluginDir, 'lib', 'client.js')
const outFile = path.join(repoRoot, 'browser-screenshots', 'preview-audio-import.html')
const source = fs.readFileSync(clientFile, 'utf8')
const cssMatch = source.match(/const CSS = `([\s\S]*?)`\s*\n\s*const STYLE_TAG_ID/)
if (cssMatch === null) throw new Error('CSS block not found')
const css = cssMatch[1]

const Fragment = Symbol('Fragment')
function createElement(type, props, ...children) {
  const flat = children.length === 0 ? undefined : children.length === 1 ? children[0] : children
  const next = props === null || props === undefined ? {} : { ...props }
  if (flat !== undefined) next.children = flat
  return { type, props: next, isElement: true }
}
let hookCursor = 0
const hookStates = []
const hookRefs = []
const windowListeners = {}
const React = {
  Component: class { constructor(props) { this.props = props; this.state = {} } setState() {} },
  createElement,
  Fragment,
  useState(init) {
    const index = hookCursor
    hookCursor += 1
    if (!(index in hookStates)) hookStates[index] = typeof init === 'function' ? init() : init
    return [hookStates[index], (value) => { hookStates[index] = typeof value === 'function' ? value(hookStates[index]) : value }]
  },
  useEffect(fn) { try { const cleanup = fn(); if (typeof cleanup === 'function') windowListeners.__cleanups?.push?.(cleanup) } catch { } },
  useLayoutEffect: () => {},
  useMemo: (fn) => fn(),
  useRef(value) {
    const index = hookCursor
    hookCursor += 1
    if (!(index in hookRefs)) hookRefs[index] = { current: value }
    return hookRefs[index]
  },
  useCallback: (fn) => fn,
  useContext: () => null,
  memo: (component) => component,
}
const fakeDocument = {
  querySelector: () => null,
  createElement: () => ({ setAttribute() {}, appendChild() {}, style: {} }),
  head: { appendChild() {} }, body: { appendChild() {} }, addEventListener() {}, removeEventListener() {}, hidden: false,
}
const fakeWindow = {
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {},
  addEventListener(type, handler) { (windowListeners[type] ??= []).push(handler) },
  removeEventListener(type, handler) {
    const list = windowListeners[type]
    if (!Array.isArray(list)) return
    const index = list.indexOf(handler)
    if (index >= 0) list.splice(index, 1)
  },
  location: { origin: 'http://127.0.0.1:43120' },
  __ModuleLoader__: { load: (options) => { globalThis.__captured = options } },
}
globalThis.window = fakeWindow
globalThis.document = fakeDocument
try { Object.defineProperty(globalThis, 'navigator', { value: { clipboard: null, mediaDevices: { enumerateDevices: async () => [] } }, configurable: true, writable: true }) } catch { globalThis.navigator = { clipboard: null } }
globalThis.fetch = async () => ({ ok: true, status: 200, async json() { return { ok: true } }, async text() { return '{}' } })

let code = source.replace(
  '    exports.apply = apply',
  '    globalThis.__TEST_HOOKS__ = { RecordModal, snapshot }\n    exports.apply = apply',
)
;(0, eval)(code)
globalThis.__captured.factory((name) => {
  if (name === 'react') return React
  throw new Error('unexpected require: ' + name)
})
const { RecordModal, snapshot } = globalThis.__TEST_HOOKS__

// 让弹窗按「装了 ffmpeg、本地转写就绪」渲染（长音频可用状态）。
snapshot.data = {
  screen: { ffmpegReady: true, importLongAudio: true, platform: 'win32' },
  transcribe: { provider: 'paraformer-local', ready: true, diarizationReady: true },
  settings: { transcribe: { provider: 'paraformer-local', cloud: {} } },
  meetings: [],
}
snapshot.speech = {
  available: true,
  selection: { providerId: 'paraformer', language: 'zh' },
  providers: [{ id: 'paraformer', phase: 'ready', label: 'Paraformer' }],
}
snapshot.live = null

const camelToKebab = (name) => name.replace(/[A-Z]/g, (char) => '-' + char.toLowerCase())
const escapeHtml = (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const styleToCss = (style) => (style === null || typeof style !== 'object' ? '' : Object.entries(style).map(([key, value]) => `${camelToKebab(key)}:${value}`).join(';'))
function toHtml(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return escapeHtml(node)
  if (Array.isArray(node)) return node.map(toHtml).join('')
  if (typeof node !== 'object' || node.isElement !== true) return ''
  if (node.type === Fragment) return toHtml(node.props?.children)
  if (typeof node.type === 'function') return toHtml(node.type(node.props ?? {}))
  const props = node.props ?? {}
  const attrs = []
  for (const [key, value] of Object.entries(props)) {
    if (key === 'children' || key === 'key' || key === 'ref' || typeof value === 'function') continue
    if (key === 'className') { attrs.push(`class="${escapeHtml(value)}"`); continue }
    if (key === 'style') { const style = styleToCss(value); if (style !== '') attrs.push(`style="${escapeHtml(style)}"`); continue }
    if (value === true) { attrs.push(key); continue }
    if (value === false || value === null || value === undefined) continue
    attrs.push(`${key}="${escapeHtml(value)}"`)
  }
  return `<${node.type}${attrs.length ? ' ' + attrs.join(' ') : ''}>${toHtml(props.children)}</${node.type}>`
}

function render() {
  hookCursor = 0
  return RecordModal({ initialTab: 'file', onClose() {}, onOpenTextImport() {}, onSummarize() {} })
}

// ① 空闲：虚线拖拽区
const idleHtml = toHtml(render())

// ② 正在拖拽：高亮拖拽区
windowListeners.dragover?.[0]?.({ preventDefault() {}, dataTransfer: { types: ['Files'], dropEffect: 'none' } })
const draggingHtml = toHtml(render())

// ③ 已选文件：文件名 + 大小 + 重新选择
windowListeners.drop?.[0]?.({
  preventDefault() {},
  relatedTarget: null,
  dataTransfer: {
    types: ['Files'],
    files: [{ name: '机场扩建项目周例会-20261118-0930.m4a', type: 'audio/x-m4a', size: 186 * 1024 * 1024 }],
  },
})
const selectedHtml = toHtml(render())

const page = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /><title>录音转写 · 文件导入区预览</title>
<style>
:root{
  --dsw-alias-bg-base:#FFFFFF;--dsw-alias-bg-overlay:#FFFFFF;--dsw-alias-bg-l2:#F8FAFE;
  --dsw-alias-label-primary:#0F172A;--dsw-alias-label-secondary:#64748B;--dsw-alias-label-primary-foreground:#FFFFFF;
  --dsw-alias-border-l1:#E4E9F2;--dsw-alias-border-l2:#D9E2F0;
  --dsw-alias-brand-primary:#2F6BFF;--dsw-alias-button-primary-fill:#2F6BFF;
  --dsw-alias-state-error-primary:#DC2626;--dsw-alias-state-success-primary:#22A06B;--dsw-alias-state-warn-label:#B45309;
  --dsw-alias-label-error:#DC2626;--dsw-alias-toast-bg:#FFFFFF;--dsw-alias-toast-label:#0F172A;
}
html,body{margin:0;background:#F4F6FA;font-family:"Microsoft YaHei UI","Microsoft YaHei",system-ui,sans-serif;color:#0F172A}
.wrap{display:flex;gap:14px;flex-wrap:wrap;align-items:flex-start;padding:16px}
.case{width:680px}
.label{font-size:12px;color:#64748B;margin:0 0 6px 2px;font-weight:600}
.surface{background:#EEF2F8;border:1px solid #E4E9F2;border-radius:14px;padding:14px;overflow:hidden}
.preview .dsm-modal-root{position:static;inset:auto;display:block;padding:0;background:transparent}
.preview .dsm-modal-mask{display:none}
.preview .dsm-modal{width:100%;max-height:none;box-shadow:0 8px 24px rgba(15,23,42,.10)}
${css}
</style></head><body><div class="wrap">
<div class="case"><div class="label">① 空闲：可以点按钮选择，也可以把文件拖进窗口</div><div class="surface preview">${idleHtml}</div></div>
<div class="case"><div class="label">② 拖拽中：虚线框变实线并高亮，提示「松开鼠标即可导入」</div><div class="surface preview">${draggingHtml}</div></div>
<div class="case"><div class="label">③ 已选中文件：显示文件名与真实大小（MB/GB），可重新选择</div><div class="surface preview">${selectedHtml}</div></div>
</div></body></html>`
fs.mkdirSync(path.dirname(outFile), { recursive: true })
fs.writeFileSync(outFile, page, 'utf8')
console.log(outFile)
