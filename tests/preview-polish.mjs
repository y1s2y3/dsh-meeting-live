/**
 * 视觉预览：原文 / 整理稿 切换。
 * 用法：node tests/preview-polish.mjs
 * 产物：browser-screenshots/preview-polish.html
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outFile = path.join(root, 'browser-screenshots', 'preview-polish.html')
let code = fs.readFileSync(path.join(root, 'src', 'lib', 'client.js'), 'utf8')
const cssMatch = code.match(/const CSS = `([\s\S]*?)`\s*\n\s*const STYLE_TAG_ID/)
if (cssMatch === null) throw new Error('CSS not found')
const css = cssMatch[1]

const hookStates = []
let hookCursor = 0
const Fragment = Symbol('Fragment')
const React = {
  Component: class { constructor(props) { this.props = props; this.state = {} } setState() { } },
  createElement(type, props, ...children) {
    const flat = children.length === 0 ? undefined : children.length === 1 ? children[0] : children
    return { type, props: { ...(props ?? {}), children: flat }, isElement: true }
  },
  useState(init) {
    const index = hookCursor++
    if (!(index in hookStates)) hookStates[index] = typeof init === 'function' ? init() : init
    return [hookStates[index], (value) => { hookStates[index] = typeof value === 'function' ? value(hookStates[index]) : value }]
  },
  useEffect(fn) { try { const cleanup = fn(); return typeof cleanup === 'function' ? cleanup : undefined } catch { return undefined } },
  useRef(init) { return { current: init } },
  useCallback(fn) { return fn },
  useMemo(fn) { return fn() },
  useContext: () => null,
  memo: (component) => component,
  Fragment,
}
globalThis.window = {
  __ModuleLoader__: { load: (opts) => { globalThis.__captured = opts } },
  setInterval: () => 0, clearInterval: () => { }, setTimeout: () => 0, clearTimeout: () => { },
  addEventListener() { }, removeEventListener() { }, location: { origin: 'http://127.0.0.1:43120' },
}
globalThis.document = {
  querySelector: () => null, createElement: () => ({ setAttribute() { }, appendChild() { }, style: {} }),
  head: { appendChild() { } }, body: { appendChild() { } }, addEventListener() { }, removeEventListener() { }, hidden: false,
}
try { Object.defineProperty(globalThis, 'navigator', { value: { clipboard: { writeText: async () => { } } }, configurable: true, writable: true }) } catch { globalThis.navigator = { clipboard: null } }
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }), text: async () => '{}' })
globalThis.localStorage = { getItem: () => null, setItem() { }, removeItem() { } }

const anchor = '    exports.apply = apply'
code = code.replace(anchor, `    globalThis.__TEST_HOOKS__ = { TranscriptSection }\n${anchor}`)
;(0, eval)(code)
globalThis.__captured.factory((name) => { if (name === 'react') return React; throw new Error('unexpected require: ' + name) })
const { TranscriptSection } = globalThis.__TEST_HOOKS__

const props = {
  transcript: 'S1：呃我们先看一下质量安全模块，然后那个这个流程图呢需要再确认一下\nS2：好的好的，那分包单位这块要补一下\nS1：对对，还有实名制数据同步的问题',
  segments: [
    { speaker: 'S1', at: 0, text: '呃我们先看一下质量安全模块，然后那个这个流程图呢需要再确认一下' },
    { speaker: 'S2', at: 30, text: '好的好的，那分包单位这块要补一下' },
    { speaker: 'S1', at: 60, text: '对对，还有实名制数据同步的问题' },
  ],
  polishedTranscript: 'S1：我们先看一下质量安全模块，这个流程图需要再确认一下。\nS2：好的，分包单位这块要补一下。\nS1：对，还有实名制数据同步的问题。',
  polishedSegments: [
    { speaker: 'S1', at: 0, text: '我们先看一下质量安全模块，这个流程图需要再确认一下。' },
    { speaker: 'S2', at: 30, text: '好的，分包单位这块要补一下。' },
    { speaker: 'S1', at: 60, text: '对，还有实名制数据同步的问题。' },
  ],
  speakerNames: {},
  hasAudio: true,
  onPolish() { },
  onEnhance() { },
  onDiarize() { },
  onDiarizeSplit() { },
  onRetranscribe() { },
}
function render(reset = true) {
  hookCursor = 0
  if (reset === true) hookStates.length = 0
  return TranscriptSection(props)
}
function collectTexts(element) {
  const out = []
  const walk = (node) => {
    if (node === null || node === undefined || typeof node === 'boolean') return
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (typeof node !== 'object' || node.isElement !== true) return
    const kids = node.props?.children
    const flat = Array.isArray(kids) ? kids : [kids]
    for (const child of flat) if (typeof child === 'string') out.push(child)
    walk(node.props?.children)
    if (node.props?.actions !== undefined) walk(node.props.actions)
  }
  walk(element)
  return out
}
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

const defaultTree = render(true)
// 默认现在显示整理稿（转写结果）；先点「原文」拿逐字稿，再点回「整理稿」。
const findToggle = (tree, label) => {
  let found = null
  const walk = (node) => {
    if (found !== null || node === null || node === undefined || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (node.isElement !== true) return
    if (node.type === 'button' && collectTexts(node).includes(label)) { found = node; return }
    walk(node.props?.children)
  }
  walk(tree)
  return found
}
const rawToggle = findToggle(defaultTree, '原文')
if (rawToggle !== null) rawToggle.props.onClick()
const rawTree = render(false)
const rawHtml = toHtml(rawTree)
const polishedToggle = findToggle(rawTree, '整理稿')
if (polishedToggle !== null) polishedToggle.props.onClick()
const polishedHtml = toHtml(render(false))

const page = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /><title>原文 / 整理稿 预览</title>
<style>
:root{
  --dsw-alias-bg-base:#FFFFFF;--dsw-alias-bg-layer-1:#FFFFFF;--dsw-alias-bg-overlay:#FFFFFF;--dsw-alias-bg-l2:#F8FAFE;
  --dsw-alias-label-primary:#0F172A;--dsw-alias-label-secondary:#64748B;--dsw-alias-label-primary-foreground:#FFFFFF;
  --dsw-alias-border-l1:#E4E9F2;--dsw-alias-border-l2:#D9E2F0;
  --dsw-alias-brand-primary:#2F6BFF;--dsw-alias-button-primary-fill:#2F6BFF;
  --dsw-alias-state-error-primary:#DC2626;--dsw-alias-state-success-primary:#22A06B;--dsw-alias-state-warn-label:#B45309;
  --dsw-alias-label-error:#DC2626;--dsw-alias-toast-bg:#FFFFFF;--dsw-alias-toast-label:#0F172A;
}
html,body{margin:0;background:#F4F6FA;font-family:"Microsoft YaHei UI","Microsoft YaHei",system-ui,sans-serif;color:#0F172A}
.wrap{display:flex;gap:16px;flex-wrap:wrap;align-items:flex-start;padding:16px}
.case{width:720px}
.label{font-size:12px;color:#64748B;margin:0 0 6px 2px;font-weight:600}
.surface{background:#FFFFFF;border:1px solid #E4E9F2;border-radius:14px;padding:14px}
${css}
</style></head><body><div class="wrap">
<div class="case"><div class="label">① 原文（逐字稿：带语气词、没有标点）</div><div class="surface">${rawHtml}</div></div>
<div class="case"><div class="label">② 整理稿（补标点、删语气词与重复；原文不变，可切回）</div><div class="surface">${polishedHtml}</div></div>
</div></body></html>`
fs.mkdirSync(path.dirname(outFile), { recursive: true })
fs.writeFileSync(outFile, page, 'utf8')
console.log(outFile)
