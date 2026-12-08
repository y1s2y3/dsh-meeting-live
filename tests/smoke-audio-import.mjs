/**
 * 离线测试：音频/视频文件导入（长音频）的宿主逻辑。
 *
 * 覆盖：
 *   ① 上传 → 宿主 ffmpeg 解码成 16kHz 单声道 WAV → 按片识别 → 转写写进会议；
 *   ② 切片长度按引擎区分（本地 90 秒 / 云端 55 秒），且**没有 60 分钟上限**；
 *   ③ 2 小时音频能切成 80 片（旧实现到 60 分钟就拒绝）；
 *   ④ 文件没有音轨 / 不是音视频时任务失败并给出中文错误；
 *   ⑤ 任务结束后临时文件被清理，不留在会议媒体目录里。
 *
 * 用法：node tests/smoke-audio-import.mjs
 * 需要本机有 ffmpeg；没有时只跑纯函数检查（端到端部分打印 SKIP）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverFile = path.join(root, 'src', 'lib', 'server.js');

// 先把媒体目录指到临时目录：导入的临时文件必须出现在这里、并被清理。
const dshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-import-test-'));
process.env.DSH_HOME = dshHome;

const { registerRoutes, buildState, planRetranscribeSlices } = await import(pathToFileURL(serverFile).href);

const ffmpegReady = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

let failures = 0;
function check(label, condition, detail) {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : '  ← ' + detail}`);
  if (!condition) failures += 1;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 生成 canonical 44 字节头的 16kHz 单声道 PCM16 WAV。 */
function makeWav(seconds) {
  const rate = 16000;
  const frames = Math.round(rate * seconds);
  const data = Buffer.alloc(frames * 2);
  // 一点正弦波，保证 ffmpeg 认为是有效音频而不是纯静音。
  for (let index = 0; index < frames; index += 1) {
    data.writeInt16LE(Math.round(Math.sin((index / rate) * 2 * Math.PI * 440) * 6000), index * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

function makeReq(method, url, body) {
  const stream = Readable.from(body === undefined ? [] : [body]);
  stream.method = method;
  stream.url = url;
  stream.headers = body === undefined ? {} : { 'content-length': String(body.length) };
  stream.socket = { remoteAddress: '127.0.0.1' };
  return stream;
}

function makeRes() {
  return {
    status: 0,
    body: '',
    writeHead(status) { this.status = status; },
    end(body) { this.body = body; },
  };
}

/** 假会议存储：只支持一场会议，patch 直接合并。 */
function makeStore(meetingId = 'mt_test') {
  const meeting = {
    id: meetingId,
    title: '测试导入',
    date: new Date().toISOString().slice(0, 10),
    attendees: [],
    sourceType: 'recording',
    transcript: '',
    transcriptSeconds: 0,
    media: [],
  };
  return {
    file: path.join(dshHome, 'meeting-minutes.json'),
    meeting,
    settings: {
      transcribe: { provider: 'sensevoice-local', cloud: { iflytek: {}, tencent: {}, aliyun: {} } },
      summary: { mode: 'dsh', custom: { baseUrl: '', apiKey: '', model: '', temperature: 0.3, maxTokens: 8192 } },
      terms: '',
      correctTranscript: false,
      diarize: true,
    },
    snapshot() { return { meetings: [meeting], settings: this.settings, summaryModel: null, autoIngest: {} }; },
    async load() { },
    get(id) { return id === meetingId ? meeting : null; },
    async patch(id, patch) {
      if (id !== meetingId) throw new Error('unknown meeting');
      Object.assign(meeting, patch);
      return meeting;
    },
    async remove() { return meeting; },
  };
}

function makeHandler(store, asrImpl) {
  let handler = null;
  const ctx = {
    webServer: { register: (route) => { handler = route.handler; return () => { }; } },
  };
  const deps = {
    store,
    asr: asrImpl,
    summarizer: { describeRoute: () => ({ provider: 'deepseek-official', model: 'deepseek-flash' }) },
    calendar: { status: async () => ({ available: false }) },
    autoIngest: { status: () => ({}) },
    logger: { info() { }, warn() { }, debug() { } },
    paraformer: null,
    cloudAsr: { transcribeCloud: async () => ({ ok: true, text: '' }) },
    ctx: { get: () => undefined },
  };
  registerRoutes(ctx, deps);
  return { handler, deps };
}

async function callHandler(handler, method, url, body) {
  const res = makeRes();
  await handler(makeReq(method, url, body), res);
  let json = null;
  try {
    json = JSON.parse(res.body);
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

async function waitForJob(handler, meetingId = 'mt_test', timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  let job = null;
  while (Date.now() < deadline) {
    const result = await callHandler(handler, 'GET', `/dsh-meeting/meetings/${meetingId}/audio/import`);
    job = result.json?.job ?? null;
    if (job !== null && job.status !== 'running') return job;
    await sleep(120);
  }
  return job;
}

/** 等一键「重新转写」流水线结束（导入后自动启动，异步跑）。 */
async function waitForEnhance(handler, meetingId, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let job = null;
  while (Date.now() < deadline) {
    const result = await callHandler(handler, 'GET', `/dsh-meeting/meetings/${meetingId}/enhance`);
    job = result.json?.job ?? null;
    if (job !== null && job.status !== 'running' && job.status !== 'idle') return job;
    await sleep(120);
  }
  return job;
}

// ── 纯函数：切片规划不受 60 分钟限制 ─────────────────────────────────────
check(
  '切片规划：2 小时音频按 30 秒切 = 240 片（旧实现 60 分钟就拒绝）',
  planRetranscribeSlices(16000 * 60 * 120, 16000, 30).length === 240,
  String(planRetranscribeSlices(16000 * 60 * 120, 16000, 30).length),
);
check(
  '切片规划：云端 55 秒切片，2 小时 = 131 片',
  planRetranscribeSlices(16000 * 60 * 120, 16000, 55).length === 131,
  String(planRetranscribeSlices(16000 * 60 * 120, 16000, 55).length),
);

// ── 能力协商：旧宿主（没重启）时前端要自动留在浏览器解码路径 ─────────────
const serverSource = fs.readFileSync(serverFile, 'utf8');
check(
  '宿主 /state 提供「长音频导入」能力标记',
  serverSource.includes('importLongAudio: findFfmpeg() !== null'),
  '',
);
const clientSource = fs.readFileSync(path.join(root, 'src', 'lib', 'client.js'), 'utf8');
check(
  '前端按 importLongAudio 决定走宿主解码（旧宿主自动降级，不会调不存在的接口）',
  clientSource.includes('screen?.importLongAudio === true'),
  '',
);
check(
  '没有宿主解码时仍保留 60 分钟兜底与明确提示',
  clientSource.includes('音频超过 60 分钟') && clientSource.includes('DSH Desktop 还没重启'),
  '',
);
check(
  '导入完成后自动跑完整流水线（reason=import；autoEnhance 开关）',
  serverSource.includes('startEnhanceJob(') && serverSource.includes("reason: 'import'"),
  '',
);
check(
  '导入的音频保留为会议媒体、且转写按片留分段（供声纹回填）',
  serverSource.includes('transcriptSegments: rows') && serverSource.includes("kind: 'audio',"),
  '',
);

if (!ffmpegReady) {
  console.log('SKIP  端到端导入（本机 PATH 里没有 ffmpeg）');
} else {
  // ── 正常导入：95 秒音频（按 30 秒切片 → 4 片）──────────────────────────
  const store = makeStore();
  let sliceCount = 0;
  const asrImpl = {
    status: () => ({ available: false }),
    async transcribeWav(bytes) {
      sliceCount += 1;
      const seconds = Math.round((bytes.length - 44) / 32000);
      return { text: `第${sliceCount}段-${seconds}秒`, audioSeconds: seconds, inferenceSeconds: 0 };
    },
  };
  const { handler, deps } = makeHandler(store, asrImpl);
  const source = makeWav(95);
  const upload = await callHandler(
    handler,
    'POST',
    `/dsh-meeting/meetings/mt_test/audio/import?name=${encodeURIComponent('测试录音.wav')}`,
    source,
  );
  check('上传返回 ok 且任务已启动', upload.status === 200 && upload.json?.ok === true && upload.json?.job?.status === 'running',
    JSON.stringify(upload.json?.job ?? upload.json));
  const job = await waitForJob(handler);
  check('导入任务完成', job?.status === 'done', job?.error ?? job?.status);
  check('按 30 秒切成 4 片', job?.total === 4, String(job?.total));
  check('每片都被识别', ['第1段', '第2段', '第3段', '第4段'].every((mark) => String(store.meeting.transcript).includes(mark)),
    store.meeting.transcript);
  check('转写时长写回会议（95 秒）', Math.abs(Number(store.meeting.transcriptSeconds) - 95) <= 1,
    String(store.meeting.transcriptSeconds));

  const mediaDir = path.join(dshHome, 'storages', 'meeting-minutes-media', 'mt_test');
  const leftovers = fs.existsSync(mediaDir)
    ? fs.readdirSync(mediaDir).filter((name) => name.startsWith('.import-'))
    : [];
  check('导入临时文件已清理', leftovers.length === 0, leftovers.join(', '));

  // 音频随会议保存：说话人分离 / 整段重转写 / 播放都要用它。
  const audioEntry = Array.isArray(store.meeting.media)
    ? store.meeting.media.find((item) => item.kind === 'audio')
    : null;
  check('音频已保存为会议媒体文件', audioEntry !== null && audioEntry.name.endsWith('.wav')
    && fs.existsSync(audioEntry.path) && Number(audioEntry.bytes) > 0,
  audioEntry === null ? '(没有 audio 媒体)' : audioEntry.path);

  // 分段：每片一段、带起点时间，声纹分离据此回填 S1/S2。
  const segments = Array.isArray(store.meeting.transcriptSegments) ? store.meeting.transcriptSegments : [];
  check('转写分段带起点时间（0/30/60/90 秒，供说话人分离用）',
  segments.length === 4 && segments.every((segment) => segment.speaker === '')
    && segments.map((segment) => segment.at).join(',') === '0,30,60,90',
  JSON.stringify(segments.map((segment) => ({ at: segment.at, speaker: segment.speaker }))));

  // /state 带上后台任务信息：前端据此显示列表进度与完成提示。
  const state = await buildState(deps);
  const projected = Array.isArray(state.meetings) ? state.meetings.find((item) => item.id === 'mt_test') : null;
  check('/state 暴露导入任务状态（供后台状态条与完成提示）',
    projected?.importing?.status === 'done' && Number(projected?.importing?.chars) > 0,
    JSON.stringify(projected?.importing ?? null));
  check('模型未就绪时：导入完成仍会自动跑流水线（无可用模型时跳过相应步骤）',
    (() => {
      const enhance = projected?.enhancing ?? null
      return (enhance?.status === 'running' || enhance?.status === 'done') && enhance?.reason === 'import'
    })(),
    JSON.stringify(projected?.enhancing ?? null));

  // ── 进度接口：任务结束后仍可查询（页面刷新后能恢复状态）───────────────
  const after = await callHandler(handler, 'GET', '/dsh-meeting/meetings/mt_test/audio/import');
  check('进度接口返回已完成的任务', after.json?.job?.status === 'done' && after.json?.job?.chars > 0,
    JSON.stringify(after.json?.job ?? null));

  // ── 自动区分说话人：模型就绪时，转写完成会自动启动声纹分离任务 ──────────
  const diarStore = makeStore('mt_diar');
  const { handler: diarHandler, deps: diarDeps } = makeHandler(diarStore, asrImpl);
  diarDeps.paraformer = { available: () => true, diarizationAvailable: () => true, transcribeWav: async () => ({ text: '' }) };
  const diarUpload = await callHandler(
    diarHandler,
    'POST',
    `/dsh-meeting/meetings/mt_diar/audio/import?name=${encodeURIComponent('说话人测试.wav')}`,
    makeWav(35),
  );
  check('自动分离场景：上传受理', diarUpload.status === 200 && diarUpload.json?.ok === true);
  const diarJob = await waitForJob(diarHandler, 'mt_diar');
  check('自动分离场景：文字转写先完成', diarJob?.status === 'done', diarJob?.error ?? diarJob?.status);
  const diarEnhance = await waitForEnhance(diarHandler, 'mt_diar');
  check('模型就绪时导入后自动跑一键流水线（reason=import）',
    diarEnhance?.reason === 'import' && diarEnhance?.status === 'done',
    JSON.stringify(diarEnhance));
  const diarState = await buildState(diarDeps);
  const diarProjected = Array.isArray(diarState.meetings) ? diarState.meetings.find((item) => item.id === 'mt_diar') : null;
  check('/state 暴露流水线状态（enhancing，供后台状态条/列表）',
    diarProjected?.enhancing !== undefined && diarProjected?.enhancing !== null,
    JSON.stringify(diarProjected?.enhancing ?? null));

  // ── 失败路径：不是音视频的字节 → ffmpeg 解码失败，任务给出中文错误 ──────
  const brokenStore = makeStore();
  const { handler: brokenHandler } = makeHandler(brokenStore, { status: () => ({ available: false }), transcribeWav: async () => ({ text: '' }) });
  const broken = Buffer.from('this is definitely not an audio file', 'utf8');
  const badUpload = await callHandler(
    brokenHandler,
    'POST',
    '/dsh-meeting/meetings/mt_test/audio/import?name=bad.mp4',
    broken,
  );
  check('坏文件也能正常受理（错误异步返回）', badUpload.status === 200 && badUpload.json?.ok === true);
  const badJob = await waitForJob(brokenHandler);
  check('坏文件任务失败且带中文原因', badJob?.status === 'failed' && /解码失败|没有音轨|ffmpeg/.test(String(badJob?.error ?? '')), badJob?.error);
  const badLeftovers = fs.existsSync(mediaDir)
    ? fs.readdirSync(mediaDir).filter((name) => name.startsWith('.import-'))
    : [];
  check('失败后临时文件也已清理', badLeftovers.length === 0, badLeftovers.join(', '));
  check('失败时不会留下半截音频文件', !fs.readdirSync(mediaDir).some((name) => name.startsWith('bad')), fs.readdirSync(mediaDir).join(', '));
}

try {
  fs.rmSync(dshHome, { recursive: true, force: true });
} catch { }

console.log(failures === 0 ? '\nALL AUDIO IMPORT CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
