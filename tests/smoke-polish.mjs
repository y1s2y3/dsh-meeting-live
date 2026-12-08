/**
 * 离线测试：整理稿（LLM 补标点 / 去语气词 / 删重复，另存不替换原文）。
 *
 * 覆盖：
 *   ① 分段切批（字数 / 条数上限）与宽松 JSON 解析；
 *   ② 逐段整理：补标点、删语气词、删重复都能生效；
 *   ③ 安全校验：模型改了任何汉字（同音替换/改写）→ 该段回退原文，不污染整理稿；
 *   ④ 宿主任务：POST /polish 启动 → 轮询完成 → 会议里写入 polishedSegments / polishedTranscript，
 *      且 transcript（原文）保持不变；
 *   ⑤ 原文被重写（PATCH transcript）后，旧整理稿自动清空，避免“整理稿与原文对不上”。
 *
 * 用法：node tests/smoke-polish.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const libDir = path.join(root, 'src', 'lib')
const { createSummarizer, parseJsonArrayLoose, planPolishBatches } = await import(pathToFileURL(path.join(libDir, 'summarize.js')).href)
const { registerRoutes, buildState } = await import(pathToFileURL(path.join(libDir, 'server.js')).href)

let failures = 0
function check(label, condition, detail) {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : '  ← ' + detail}`)
  if (!condition) failures += 1
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ── ① 纯函数：切批与 JSON 解析 ────────────────────────────────────────────
const batchRows = [
  { index: 0, text: '一'.repeat(100) },
  { index: 1, text: '二'.repeat(100) },
  { index: 2, text: '三'.repeat(100) },
  { index: 3, text: '四'.repeat(100) },
]
const batches = planPolishBatches(batchRows, { maxChars: 250, maxItems: 12 })
check('切批：按字数上限分成两批', batches.length === 2 && batches[0].length === 2 && batches[1].length === 2,
  JSON.stringify(batches.map((batch) => batch.length)))
const byItems = planPolishBatches(batchRows, { maxChars: 100000, maxItems: 3 })
check('切批：按条数上限切分', byItems.length === 2 && byItems[0].length === 3 && byItems[1].length === 1,
  JSON.stringify(byItems.map((batch) => batch.length)))
check('JSON 解析：容忍 ```json 围栏与前后说明', Array.isArray(parseJsonArrayLoose('好的：\n```json\n[{"id":0,"text":"你好。"}]\n```')),
  '')
check('JSON 解析：非数组返回 null', parseJsonArrayLoose('{"id":0}') === null, '')

// ── ②③ 逐段整理 + 汉字安全校验（假模型）──────────────────────────────────
const fakeLlm = {
  prepareCall: async () => ({
    config: {},
    stream: (options) => (async function* generate() {
      const payload = JSON.parse(options.messages[0].content[0].text)
      const items = payload.map((item) => {
        if (item.text.includes('这个方案')) return { id: item.id, text: '那个方案。' } // 故意改字 → 应回退
        let text = String(item.text).replace(/呃/g, '').replace(/提提/g, '提')
        if (!/[。！？]$/.test(text)) text += '。'
        return { id: item.id, text }
      })
      yield { type: 'text-delta', text: JSON.stringify(items) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })(),
  }),
}
const summarizer = createSummarizer({
  ctx: { get: (service) => (service === 'llm' ? fakeLlm : undefined) },
  logger: { info() { }, warn() { }, debug() { } },
})
const sourceSegments = [
  { speaker: 'S1', at: 0, text: '呃我们今天开个会' },
  { speaker: 'S2', at: 30, text: '提提意见' },
  { speaker: 'S1', at: 60, text: '这个方案可以' },
]
const polished = await summarizer.polishSegments(sourceSegments, { selection: { provider: 'fake', model: 'fake' } })
check('整理：删除语气词并补标点', polished.segments[0].text === '我们今天开个会。', polished.segments[0].text)
check('整理：删除重复字词', polished.segments[1].text === '提意见。', polished.segments[1].text)
check('整理：模型改字的段落回退原文', polished.segments[2].text === '这个方案可以', polished.segments[2].text)
check('整理：统计 changed / fallback', polished.changed === 2 && polished.fallback === 1,
  JSON.stringify({ changed: polished.changed, fallback: polished.fallback }))
check('整理：说话人与时间戳保持不变',
  polished.segments.map((segment) => segment.speaker + '@' + segment.at).join(',') === 'S1@0,S2@30,S1@60',
  JSON.stringify(polished.segments.map((segment) => [segment.speaker, segment.at])))

// ── ④ 宿主任务：启动 → 完成 → 另存整理稿，原文不动 ──────────────────────────
function makeReq(method, url, body) {
  const stream = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')])
  stream.method = method
  stream.url = url
  stream.headers = body === undefined ? {} : { 'content-type': 'application/json' }
  stream.socket = { remoteAddress: '127.0.0.1' }
  return stream
}
function makeRes() {
  return {
    status: 0,
    body: '',
    writeHead(status) { this.status = status; },
    end(body) { this.body = body; },
  }
}
async function call(handler, method, url, body) {
  const res = makeRes()
  await handler(makeReq(method, url, body), res)
  let json = null
  try { json = JSON.parse(res.body) } catch { json = null }
  return { status: res.status, json }
}
function makeStore() {
  const meeting = {
    id: 'mt_test',
    title: '整理稿测试',
    date: new Date().toISOString().slice(0, 10),
    attendees: [],
    sourceType: 'recording',
    transcript: 'S1：呃我们今天开会\nS2：提提意见',
    transcriptSeconds: 60,
    transcriptSegments: [
      { speaker: 'S1', at: 0, text: '呃我们今天开会' },
      { speaker: 'S2', at: 30, text: '提提意见' },
    ],
    polishedTranscript: '',
    polishedSegments: [],
    polishedAt: '',
    polishedModel: '',
  }
  return {
    meeting,
    settings: {
      transcribe: { provider: 'sensevoice-local', cloud: {} },
      summary: { mode: 'dsh', custom: { baseUrl: '', apiKey: '', model: '', temperature: 0.3, maxTokens: 8192 } },
      diarize: false,
    },
    summaryModel: { provider: 'fake', model: 'fake' },
    async load() { },
    get(id) { return id === 'mt_test' ? meeting : null; },
    snapshot() { return { meetings: [meeting], settings: this.settings, summaryModel: this.summaryModel, autoIngest: {} } },
    async patch(id, patch) {
      if (id !== 'mt_test') throw new Error('unknown meeting')
      Object.assign(meeting, patch)
      return meeting
    },
    async setSummaryModel(next) { this.summaryModel = next },
  }
}
async function waitPolish(handler, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const result = await call(handler, 'GET', '/dsh-meeting/meetings/mt_test/polish')
    const job = result.json?.job ?? null
    if (job !== null && job.status !== 'running') return job
    await sleep(80)
  }
  return null
}

const store = makeStore()
let handler = null
const ctx = { webServer: { register: (route) => { handler = route.handler; return () => { } } } }
const deps = {
  store,
  asr: { status: () => ({ available: false }) },
  summarizer,
  calendar: { status: async () => ({ available: false }) },
  autoIngest: { status: () => ({}) },
  logger: { info() { }, warn() { }, debug() { } },
  paraformer: null,
  cloudAsr: { transcribeCloud: async () => ({ ok: true, text: '' }) },
  ctx: { get: () => undefined },
}
registerRoutes(ctx, deps)
const started = await call(handler, 'POST', '/dsh-meeting/meetings/mt_test/polish')
check('宿主：POST /polish 启动任务', started.status === 200 && started.json?.ok === true && started.json?.job?.status === 'running',
  JSON.stringify(started.json?.job ?? started.json))
const job = await waitPolish(handler)
check('宿主：整理任务完成', job?.status === 'done', job?.error ?? job?.status)
check('宿主：写入 polishedSegments（说话人/时间戳保留）',
  Array.isArray(store.meeting.polishedSegments) && store.meeting.polishedSegments.length === 2
    && store.meeting.polishedSegments[0].speaker === 'S1'
    && store.meeting.polishedSegments[0].text === '我们今天开会。',
  JSON.stringify(store.meeting.polishedSegments))
check('宿主：写入 polishedTranscript 与时间', typeof store.meeting.polishedTranscript === 'string'
  && store.meeting.polishedTranscript.includes('我们今天开会。') && store.meeting.polishedAt !== '',
  JSON.stringify({ text: store.meeting.polishedTranscript, at: store.meeting.polishedAt }))
check('宿主：原文 transcript 保持不变', store.meeting.transcript === 'S1：呃我们今天开会\nS2：提提意见', store.meeting.transcript)
const state = await buildState(deps)
check('/state 暴露整理任务状态（后台状态条用）', state.meetings?.[0]?.polishing?.status === 'done',
  JSON.stringify(state.meetings?.[0]?.polishing ?? null))

// ── ⑤ 原文被重写 → 旧整理稿自动清空 ─────────────────────────────────────
const patched = await call(handler, 'PATCH', '/dsh-meeting/meetings/mt_test', { transcript: '全新的原文' })
check('原文重写后整理稿自动清空',
  patched.status === 200 && store.meeting.transcript === '全新的原文'
    && store.meeting.polishedTranscript === '' && Array.isArray(store.meeting.polishedSegments)
    && store.meeting.polishedSegments.length === 0,
  JSON.stringify({ transcript: store.meeting.transcript, polished: store.meeting.polishedSegments.length }))

console.log(failures === 0 ? '\nALL POLISH CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
process.exit(failures === 0 ? 0 : 1)
