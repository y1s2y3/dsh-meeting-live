/**
 * 离线测试：一键「重新转写」流水线（合并四个按钮）。
 *
 * 覆盖：
 *   ① 路由：POST /enhance 启动、GET 查进度、重复点击复用同一个任务；
 *   ② 编排：优先「按说话人切句」；失败时自动回退「整段重转写 → 重新分离说话人」；
 *   ③ 最后生成整理稿，且 /state 暴露 enhancing 状态（后台状态条用）；
 *   ④ 最终没有可用文本时报错，避免把会议内容清空。
 *
 * 用法：node tests/smoke-enhance.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const libDir = path.join(root, 'src', 'lib')
const { registerRoutes, buildState } = await import(pathToFileURL(path.join(libDir, 'server.js')).href)

let failures = 0
function check(label, condition, detail) {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : '  ← ' + detail}`)
  if (!condition) failures += 1
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// 简易 WAV（16kHz 单声道 16bit，1 秒静音）——给重转写解码用
function makeWav(seconds = 1) {
  const rate = 16000
  const data = Buffer.alloc(rate * seconds * 2)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(rate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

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

function makeStore(meetingId, audioPath) {
  const meeting = {
    id: meetingId,
    title: '一键重新转写测试',
    date: new Date().toISOString().slice(0, 10),
    attendees: [],
    sourceType: 'recording',
    transcript: '旧的原始转写',
    transcriptSeconds: 1,
    transcriptSegments: [{ speaker: '', text: '旧的原始转写', at: 0 }],
    media: [{ kind: 'audio', name: 'test.wav', path: audioPath, bytes: 32000, seconds: 1, savedAt: new Date().toISOString() }],
    polishedTranscript: '',
    polishedSegments: [],
    polishedAt: '',
    polishedModel: '',
  }
  return {
    meeting,
    settings: {
      transcribe: { provider: 'paraformer-local', cloud: {} },
      summary: { mode: 'dsh', custom: { baseUrl: '', apiKey: '', model: '', temperature: 0.3, maxTokens: 8192 } },
      diarize: true,
      diarizeAutoSpeakers: true,
      diarizeMerge: true,
      diarizeMergeThreshold: 0.68,
      correctTranscript: false,
      autoEnhance: true,
    },
    summaryModel: { provider: 'fake', model: 'fake' },
    async load() { },
    get(id) { return id === meetingId ? meeting : null; },
    snapshot() { return { meetings: [meeting], settings: this.settings, summaryModel: this.summaryModel, autoIngest: {} } },
    async patch(id, patch) {
      if (id !== meetingId) throw new Error('unknown meeting')
      Object.assign(meeting, patch)
      return meeting
    },
    async setSummaryModel(next) { this.summaryModel = next },
  }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-enhance-test-'))
const audioPath = path.join(tmpDir, 'test.wav')
fs.writeFileSync(audioPath, makeWav(1))

const store = makeStore('mt_enhance', audioPath)
let handler = null
const ctx = { webServer: { register: (route) => { handler = route.handler; return () => { } } } }
const deps = {
  store,
  asr: { status: () => ({ available: false }) },
  summarizer: {
    describeRoute: () => ({ provider: 'fake', model: 'fake' }),
    async polishSegments(segments) {
      // 只做最简单的“补标点”演示；保持说话人/时间戳不变。
      return {
        segments: segments.map((segment, index) => ({
          speaker: segment.speaker,
          at: segment.at,
          text: String(segment.text) + (index === 0 ? '。' : '。'),
        })),
        total: segments.length,
        changed: segments.length,
        fallback: 0,
        batches: 1,
      }
    },
  },
  calendar: { status: async () => ({ available: false }) },
  autoIngest: { status: () => ({}) },
  logger: { info() { }, warn() { }, debug() { } },
  paraformer: {
    available: () => true,
    diarizationAvailable: () => true,
    decodeWavToSamples: () => ({ samples: new Float32Array(16000), sampleRate: 16000 }),
    transcribeWav: async () => ({ text: '回退重转写后的文字'.repeat(12) }),
  },
  cloudAsr: { transcribeCloud: async () => ({ ok: true, text: '' }) },
  ctx: { get: () => undefined },
}
registerRoutes(ctx, deps)

// ① 启动 → 连点复用 → 完成
const started = await call(handler, 'POST', '/dsh-meeting/meetings/mt_enhance/enhance')
check('POST /enhance 启动流水线', started.status === 200 && started.json?.ok === true && started.json?.job?.status === 'running',
  JSON.stringify(started.json?.job ?? started.json))
const again = await call(handler, 'POST', '/dsh-meeting/meetings/mt_enhance/enhance')
check('运行中重复点击复用同一个任务（不重复跑）', again.json?.job?.startedAt === started.json?.job?.startedAt,
  JSON.stringify({ first: started.json?.job?.startedAt, second: again.json?.job?.startedAt }))

let job = null
const deadline = Date.now() + 40000
while (Date.now() < deadline) {
  const status = await call(handler, 'GET', '/dsh-meeting/meetings/mt_enhance/enhance')
  job = status.json?.job ?? null
  if (job !== null && job.status !== 'running') break
  await sleep(120)
}
check('流水线完成', job?.status === 'done', job?.error ?? job?.status)
check('按说话人切句失败时自动回退整段重转写',
  typeof job?.note === 'string' && job.note.includes('回退') && store.meeting.transcript.includes('回退重转写后的文字'),
  JSON.stringify({ note: job?.note, transcript: store.meeting.transcript.slice(0, 80) }))
check('流水线最后生成整理稿', Array.isArray(store.meeting.polishedSegments) && store.meeting.polishedSegments.length > 0
  && store.meeting.polishedTranscript !== '',
  JSON.stringify(store.meeting.polishedSegments))
check('原文与整理稿分开保存（原文未被整理稿覆盖）', store.meeting.transcript.includes('回退重转写后的文字'),
  store.meeting.transcript.slice(0, 60))

const state = await buildState(deps)
const projected = state.meetings?.find((item) => item.id === 'mt_enhance')
check('/state 暴露 enhancing 状态（后台状态条/列表用）', projected?.enhancing !== undefined && projected?.enhancing !== null,
  JSON.stringify(projected?.enhancing ?? null))

// ② 无文本可写时不要清空会议：删掉转写和音频再跑
store.meeting.transcript = ''
store.meeting.transcriptSegments = []
store.meeting.media = []
const emptyRun = await call(handler, 'POST', '/dsh-meeting/meetings/mt_enhance/enhance')
let emptyJob = null
const emptyDeadline = Date.now() + 15000
while (Date.now() < emptyDeadline) {
  const status = await call(handler, 'GET', '/dsh-meeting/meetings/mt_enhance/enhance')
  emptyJob = status.json?.job ?? null
  if (emptyJob !== null && emptyJob.status !== 'running') break
  await sleep(120)
}
check('没有可用音频/文本时任务报错并保留原内容', emptyJob?.status === 'error' && store.meeting.transcript === '',
  JSON.stringify({ job: emptyJob?.status, error: emptyJob?.error, transcript: store.meeting.transcript }))

// ③ 源码约束：切句结果过度分割（>12 人）时自动回退「整段重转写 + 重新分离」，避免短切片丢字
const serverSource = fs.readFileSync(path.join(root, 'src', 'lib', 'server.js'), 'utf8')
check('切句过度分割时回退整段重转写', serverSource.includes('overSegmented')
  && serverSource.includes('疑似过度分割') && serverSource.includes('DIARIZE_WARN_SPEAKERS'), '')
check('支持按指定人数一键重跑（body.speakers）', serverSource.includes('body?.speakers')
  && serverSource.includes('speakerCount: requestedSpeakers') && serverSource.includes('forcedSpeakers'), '')
const clientSource = fs.readFileSync(path.join(root, 'src', 'lib', 'client.js'), 'utf8')
check('说话人数异常时前端提供按人数重跑', clientSource.includes('实际人数可能更少')
  && clientSource.includes("'按 ' + String(count) + ' 人重跑'"), '')

fs.rmSync(tmpDir, { recursive: true, force: true })
console.log(failures === 0 ? '\nALL ENHANCE CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
process.exit(failures === 0 ? 0 : 1)
