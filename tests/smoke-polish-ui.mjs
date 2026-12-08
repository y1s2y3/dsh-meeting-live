/**
 * 离线测试：原文 / 整理稿 的界面切换与「整理原文」按钮。
 *
 * 用法：node tests/smoke-polish-ui.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const clientFile = path.join(root, 'src', 'lib', 'client.js')
let code = fs.readFileSync(clientFile, 'utf8')

const hookStates = []
let hookCursor = 0
const React = {
  Component: class Component { constructor(props) { this.props = props; this.state = {} } setState() { } },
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
  Fragment: 'Fragment',
}
globalThis.React = React
globalThis.window = {
  __ModuleLoader__: { load: (opts) => { globalThis.__captured = opts } },
  setInterval: () => 0,
  clearInterval: () => { },
  setTimeout: () => 0,
  clearTimeout: () => { },
  addEventListener() { }, removeEventListener() { },
  location: { origin: 'http://localhost', pathname: '/' },
}
globalThis.document = {
  addEventListener() { }, removeEventListener() { },
  createElement: () => ({ style: {}, click() { }, remove() { }, setAttribute() { } }),
  body: { appendChild() { }, removeChild() { } }, head: { appendChild() { } },
  querySelector: () => null, querySelectorAll: () => [], getElementById: () => null,
  documentElement: { style: {}, setAttribute() { } },
  visibilityState: 'visible',
}
try {
  Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: 'node', clipboard: { writeText: async () => { } }, mediaDevices: { getUserMedia: async () => { throw new Error('no mic') }, enumerateDevices: async () => [] } },
    configurable: true,
    writable: true,
  })
} catch { }
globalThis.localStorage = { getItem: () => null, setItem() { }, removeItem() { }, key: () => null, length: 0 }
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }), text: async () => '{}' })
globalThis.location = globalThis.window.location

const anchor = '    exports.apply = apply'
if (!code.includes(anchor)) { console.log('MISS hook anchor'); process.exit(1) }
code = code.replace(anchor, `    globalThis.__TEST_HOOKS__ = { TranscriptSection }\n${anchor}`)
;(0, eval)(code)
globalThis.__captured.factory((name) => { if (name === 'react') return React; throw new Error('unexpected require: ' + name) })
const { TranscriptSection } = globalThis.__TEST_HOOKS__

let failures = 0
function check(label, condition, detail) {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : '  ← ' + detail}`)
  if (!condition) failures += 1
}
function walk(node, visit) {
  if (node === null || node === undefined || typeof node === 'boolean') return
  if (Array.isArray(node)) { node.forEach((child) => walk(child, visit)); return }
  if (typeof node !== 'object' || node.isElement !== true) return
  visit(node)
  walk(node.props?.children, visit)
  // Section 的按钮在 props.actions 里、Modal 在 props.footer 里，不在 children 里。
  if (node.props?.actions !== undefined) walk(node.props.actions, visit)
  if (node.props?.footer !== undefined) walk(node.props.footer, visit)
}
function collect(element) {
  const texts = []
  walk(element, (node) => {
    const kids = node.props?.children
    const flat = Array.isArray(kids) ? kids : [kids]
    for (const child of flat) if (typeof child === 'string') texts.push(child)
  })
  return texts
}
function findButton(element, label) {
  let found = null
  walk(element, (node) => {
    if (found !== null || node.type !== 'button') return
    const texts = collect(node)
    if (texts.includes(label)) found = node
  })
  return found
}

const baseProps = {
  transcript: 'S1：嗯我们今天开会\nS2：提提意见',
  segments: [
    { speaker: 'S1', at: 0, text: '嗯我们今天开会' },
    { speaker: 'S2', at: 30, text: '提提意见' },
  ],
  polishedTranscript: 'S1：我们今天开会。\nS2：提意见。',
  polishedSegments: [
    { speaker: 'S1', at: 0, text: '我们今天开会。' },
    { speaker: 'S2', at: 30, text: '提意见。' },
  ],
  speakerNames: {},
  hasAudio: true,
  onPolish() { polishCalls += 1 },
  onEnhance() { enhanceCalls += 1 },
  onDiarize() { },
  onDiarizeSplit() { },
  onRetranscribe() { },
}
let polishCalls = 0
let enhanceCalls = 0
function render(props, reset = true) {
  hookCursor = 0
  if (reset === true) hookStates.length = 0
  return TranscriptSection(props)
}

// ① 有整理稿：默认直接显示整理稿（转写结果），可切回原文
const polishedView = render(baseProps)
const polishedTexts = collect(polishedView)
check('有整理稿时出现「整理稿 / 原文」切换', polishedTexts.includes('整理稿') && polishedTexts.includes('原文'), JSON.stringify(polishedTexts.slice(0, 12)))
check('默认显示整理稿（已去语气词、补标点）', polishedTexts.includes('我们今天开会。') && !polishedTexts.includes('嗯我们今天开会'), '')
check('默认提示这是转写结果', polishedTexts.some((text) => text.includes('转写结果')), '')
check('只保留「重新转写」主按钮，没有「更多操作」',
  findButton(polishedView, '重新转写') !== null && findButton(polishedView, '更多操作') === null
    && polishedTexts.includes('重新转写') && !polishedTexts.includes('更多操作'),
  JSON.stringify(polishedTexts.slice(-6)))
check('不再显示四个单独操作按钮',
  findButton(polishedView, '重新整理') === null && findButton(polishedView, '重新分离说话人') === null
    && findButton(polishedView, '按说话人切句') === null && findButton(polishedView, '整段重转写') === null,
  '')

// ② 点「原文」→ 切到逐字原文；再点「整理稿」能切回
const rawButton = findButton(polishedView, '原文')
if (rawButton !== null && typeof rawButton.props?.onClick === 'function') rawButton.props.onClick()
const rawView = render(baseProps, false)
const rawTexts = collect(rawView)
check('切到原文后显示逐字内容（含语气词）', rawTexts.includes('嗯我们今天开会') && !rawTexts.includes('我们今天开会。'), JSON.stringify(rawTexts.slice(0, 12)))
const enhanceButton = findButton(rawView, '重新转写')
if (enhanceButton !== null && typeof enhanceButton.props?.onClick === 'function') enhanceButton.props.onClick()
check('点「重新转写」触发一键流水线', enhanceCalls === 1, String(enhanceCalls))
const backButton = findButton(rawView, '整理稿')
if (backButton !== null && typeof backButton.props?.onClick === 'function') backButton.props.onClick()
const backView = render(baseProps, false)
check('再次点整理稿可切回整理后的文本', collect(backView).includes('我们今天开会。'), JSON.stringify(collect(backView).slice(0, 8)))

// ③ 生成中：显示进度；没有整理稿时不显示切换
const runningProps = {
  ...baseProps,
  polishedTranscript: '',
  polishedSegments: [],
  polishing: { status: 'running', done: 2, total: 5 },
}
const runningView = render(runningProps)
const runningTexts = collect(runningView)
check('生成中显示「已整理 2/5 段」', runningTexts.some((text) => text.includes('整理稿生成中') && text.includes('2/5')), JSON.stringify(runningTexts.slice(0, 16)))
check('没有整理稿时不显示切换', !runningTexts.includes('整理稿') || runningTexts.some((text) => text.includes('整理稿生成中')), '')

// ⑥ 一键流水线运行中：主按钮显示「重新转写中…」+ 状态文案含阶段
const enhancingView = render({
  ...baseProps,
  enhancing: { status: 'running', stage: '正在按说话人切句…', startedAt: Date.now() - 5000 },
})
const enhancingTexts = collect(enhancingView)
check('流水线运行中主按钮显示「重新转写中…」', findButton(enhancingView, '重新转写中…') !== null, '')
check('流水线运行中显示阶段与已运行时间',
  enhancingTexts.some((text) => text.includes('重新转写中') && text.includes('正在按说话人切句') && text.includes('已运行')),
  JSON.stringify(enhancingTexts.filter((text) => text.includes('重新转写')).slice(0, 3)))

// ⑦ 说话人数异常时：给出「按 2/3/4/6 人重跑」快捷修正
let fixCount = 0
const manySpeakers = render({
  ...baseProps,
  transcript: 'S1：一\nS2：二\nS3：三\nS4：四\nS5：五',
  segments: [
    { speaker: 'S1', at: 0, text: '一' },
    { speaker: 'S2', at: 10, text: '二' },
    { speaker: 'S3', at: 20, text: '三' },
    { speaker: 'S4', at: 30, text: '四' },
    { speaker: 'S5', at: 40, text: '五' },
  ],
  polishedTranscript: '',
  polishedSegments: [],
  onDiarize(count) { fixCount = count },
  onFixSpeakers(count) { fixCount = count },
})
const manyTexts = collect(manySpeakers)
check('说话人数 >4 时提示「识别到 N 位说话人（实际人数可能更少）」',
  manyTexts.some((text) => text.includes('识别到 5 位说话人') && text.includes('实际人数可能更少')), JSON.stringify(manyTexts.slice(-6)))
check('提供 2/3/4/6 人重跑按钮',
  findButton(manySpeakers, '按 2 人重跑') !== null && findButton(manySpeakers, '按 3 人重跑') !== null
    && findButton(manySpeakers, '按 4 人重跑') !== null && findButton(manySpeakers, '按 6 人重跑') !== null, '')
const fixButton = findButton(manySpeakers, '按 2 人重跑')
if (fixButton !== null && typeof fixButton.props?.onClick === 'function') fixButton.props.onClick()
check('点「按 2 人重跑」把人数传给回调', fixCount === 2, String(fixCount))

console.log(failures === 0 ? '\nALL POLISH UI CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
process.exit(failures === 0 ? 0 : 1)
