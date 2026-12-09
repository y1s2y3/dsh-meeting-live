/**
 * 本地「Paraformer + cam++」语音引擎（sherpa-onnx）。
 *
 * 与内置 SenseVoice 的区别：
 * - 识别模型换成 Paraformer（中文长句/专业词更稳）；
 * - 额外用 pyannote 分段 + cam++ 声纹做**真说话人分离**（不是靠音高猜）；
 * - 整段音频跑一次分离，得到「说话人编号 + 起止时间 + 文本」。
 *
 * sherpa-onnx-node 随 DSH 桌面端安装（app/node_modules），插件通过
 * createRequire 从应用目录解析，避免额外依赖。
 *
 * @module dsh-meeting-live/paraformer
 */
import { createRequire } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 采样率（与 sherpa-onnx 的 16k 模型保持一致）。 */
const SAMPLE_RATE = 16000

/** 解析 sherpa-onnx-node：从 DSH 应用目录 require。 */
function loadSherpa() {
  /** 候选应用目录（其下应有 node_modules/sherpa-onnx-node）。 */
  const appDirs = []
  const pushDir = (dir) => {
    if (typeof dir !== 'string' || dir === '') return
    const normalized = dir.replace(/[\\/]+$/, '')
    if (normalized !== '' && !appDirs.includes(normalized)) appDirs.push(normalized)
  }
  if (typeof process.resourcesPath === 'string' && process.resourcesPath !== '') {
    pushDir(join(process.resourcesPath, 'app'))
  }
  const localAppData = process.env.LOCALAPPDATA ?? ''
  if (localAppData !== '') pushDir(join(localAppData, 'Programs', 'DSH Desktop', 'resources', 'app'))
  const programFiles = process.env.ProgramFiles ?? ''
  if (programFiles !== '') pushDir(join(programFiles, 'DSH Desktop', 'resources', 'app'))
  if (typeof process.execPath === 'string' && process.execPath !== '') {
    const exeDir = dirname(process.execPath)
    pushDir(join(exeDir, 'resources', 'app'))
    pushDir(exeDir)
  }

  // 记录每次失败的真实原因：旧实现把 require 异常整个吞掉，只能报一句
  // 「没有找到本机语音引擎」，既无法判断是路径问题还是原生模块加载失败，
  // 也没法让用户自己修。现在把错误文本带出来。
  const failures = []
  for (const appDir of appDirs) {
    const packageDir = join(appDir, 'node_modules', 'sherpa-onnx-node')
    if (!existsSync(packageDir)) continue
    // ① 正常解析：从应用目录的 package.json 出发
    try {
      return createRequire(join(appDir, 'package.json'))('sherpa-onnx-node')
    } catch (error) {
      failures.push(`解析包名失败（${appDir}）：${error?.message ?? String(error)}`)
    }
    // ② 兜底：直接 require 包入口文件，绕开 Node 的包解析规则
    for (const entry of [join(packageDir, 'sherpa-onnx.js'), packageDir]) {
      try {
        return createRequire(join(appDir, 'package.json'))(entry)
      } catch (error) {
        failures.push(`直接加载失败（${entry}）：${error?.message ?? String(error)}`)
      }
    }
  }

  const tried = appDirs.length > 0 ? appDirs.join('；') : '（未找到桌面端安装目录）'
  const detail = failures.length > 0 ? `\n尝试记录：${failures.slice(0, 4).join('\n')}` : ''
  throw new Error(
    '没有找到本机语音引擎（sherpa-onnx-node），无法使用 Paraformer 本地转写。' +
    `已查找目录：${tried}。若桌面端刚升级或正在安装，完全退出并重启桌面端后重试。${detail}`,
  )
}

/** 解析 16k 单声道 PCM16 WAV → Float32Array（[-1,1]）。 */
export function decodeWavToSamples(buffer) {
  // 兼容 Uint8Array：HTTP 路由历史上有返回 Uint8Array 的情况，不能只认 Buffer。
  const wav = Buffer.isBuffer(buffer)
    ? buffer
    : (buffer instanceof Uint8Array ? Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength) : null)
  if (!wav || wav.length < 44) throw new Error('音频数据无效')
  buffer = wav
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('音频数据不是 WAV 格式')
  }
  let offset = 12
  let sampleRate = 16000
  let channels = 1
  let bits = 16
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4)
    const size = buffer.readUInt32LE(offset + 4)
    const body = offset + 8
    if (id === 'fmt ') {
      channels = buffer.readUInt16LE(body + 2)
      sampleRate = buffer.readUInt32LE(body + 4)
      bits = buffer.readUInt16LE(body + 14)
    } else if (id === 'data') {
      const available = Math.min(size, buffer.length - body)
      if (bits !== 16) throw new Error('只支持 16bit PCM WAV')
      const frames = Math.floor(available / 2 / channels)
      const out = new Float32Array(frames)
      for (let frame = 0; frame < frames; frame += 1) {
        const index = body + frame * 2 * channels
        out[frame] = buffer.readInt16LE(index) / 32768
      }
      return { samples: out, sampleRate, channels }
    }
    offset = body + size + (size % 2)
  }
  throw new Error('音频数据里没有找到 PCM 数据段')
}

/** 简易线性重采样（目标 16k）。 */
function to16k(samples, sampleRate) {
  if (sampleRate === 16000) return samples
  const ratio = sampleRate / 16000
  const length = Math.max(1, Math.floor(samples.length / ratio))
  const out = new Float32Array(length)
  for (let index = 0; index < length; index += 1) {
    const position = index * ratio
    const left = Math.floor(position)
    const right = Math.min(samples.length - 1, left + 1)
    const weight = position - left
    out[index] = samples[left] * (1 - weight) + samples[right] * weight
  }
  return out
}

/** 读音频文件为 16k float32 样本。 */
export function readAudioFile(path) {
  const buffer = readFileSync(path)
  const decoded = decodeWavToSamples(buffer)
  if (decoded.channels !== 1) {
    // 多声道混成单声道
    const mono = new Float32Array(Math.floor(decoded.samples.length / decoded.channels))
    for (let index = 0; index < mono.length; index += 1) {
      let sum = 0
      for (let channel = 0; channel < decoded.channels; channel += 1) {
        sum += decoded.samples[index * decoded.channels + channel] ?? 0
      }
      mono[index] = sum / decoded.channels
    }
    return { samples: to16k(mono, decoded.sampleRate), sampleRate: 16000 }
  }
  return { samples: to16k(decoded.samples, decoded.sampleRate), sampleRate: 16000 }
}

/**
 * 创建本地 Paraformer 引擎。
 * @param options - `{ models, logger }`；models 形如：
 *   `{ paraformer: { model, tokens }, segmentation: { model }, campplus: { model } }`。
 */
export function createParaformerEngine(options = {}) {
  const logger = options.logger
  const models = options.models ?? {}
  let sherpa = null
  let recognizer = null
  /** 按聚类参数缓存分离器：numClusters/threshold 不同需要不同实例。 */
  const diarizers = new Map()
  /** cam++ 声纹向量提取器（懒加载；用于分离质量评分与同人合并）。 */
  let embeddingExtractor = null

  const paraformerModel = models.paraformer?.model ?? ''
  const paraformerTokens = models.paraformer?.tokens ?? ''
  // 粤语模型（Conformer-Yue，U2++ CTC）与普通话 Paraformer 二选一即可启用本地转写。
  const cantoneseModel = models.cantonese?.model ?? ''
  const cantoneseTokens = models.cantonese?.tokens ?? ''
  const segmentationModel = models.segmentation?.model ?? ''
  const campplusModel = models.campplus?.model ?? ''

  /** 识别语言展示名。 */
  const LANGUAGE_TITLES = { mandarin: '普通话', cantonese: '粤语' }
  /** 当前识别语言：'mandarin'（Paraformer-zh）或 'cantonese'（Conformer-Yue）。 */
  let language = options.language === 'cantonese' ? 'cantonese' : 'mandarin'

  /** 某语言对应的模型文件。 */
  function modelPathsFor(target) {
    return target === 'cantonese'
      ? { model: cantoneseModel, tokens: cantoneseTokens }
      : { model: paraformerModel, tokens: paraformerTokens }
  }

  /** 某语言的识别模型是否齐全。 */
  function availableFor(target) {
    const paths = modelPathsFor(target)
    return paths.model !== '' && paths.tokens !== '' && existsSync(paths.model) && existsSync(paths.tokens)
  }

  /** 识别模型是否齐全（不传参数时看当前语言）。 */
  function available(target) {
    return availableFor(target === undefined ? language : target)
  }

  /** 普通话 / 粤语模型各自是否就绪。 */
  function languagesReady() {
    return { mandarin: availableFor('mandarin'), cantonese: availableFor('cantonese') }
  }

  /** 本地转写是否可用：普通话或粤语任一模型就绪即可。 */
  function anyAvailable() {
    const ready = languagesReady()
    return ready.mandarin || ready.cantonese
  }

  /** 当前识别语言。 */
  function getLanguage() {
    return language
  }

  /** 切换识别语言；切换后旧识别器作废（下次识别时重建）。 */
  function setLanguage(target) {
    const next = target === 'cantonese' ? 'cantonese' : 'mandarin'
    if (next === language) return language
    language = next
    recognizer = null
    logger?.info?.(`meeting-minutes: 本地识别语言切换为${LANGUAGE_TITLES[next]}`)
    return language
  }

  /** 清掉已加载的识别器：模型重装/卸载后必须调用，否则会继续用旧模型实例。 */
  function reset() {
    recognizer = null
  }

  /** 说话人分离模型是否齐全（与识别语言无关，cam++ 不区分语种）。 */
  function diarizationAvailable() {
    return anyAvailable() && existsSync(segmentationModel) && existsSync(campplusModel)
  }

  function ensureSherpa() {
    if (sherpa !== null) return sherpa
    try {
      sherpa = loadSherpa()
    } catch (error) {
      // 加载失败写进宿主日志，便于事后定位（UI 上只看到一句通用提示）。
      logger?.warn?.(`meeting-minutes: 本地语音引擎加载失败：${error?.message ?? String(error)}`)
      throw error
    }
    return sherpa
  }

  /** cam++ 声纹模型是否就绪（用于提取说话人向量）。 */
  function embeddingAvailable() {
    return existsSync(campplusModel)
  }

  function ensureEmbeddingExtractor() {
    if (embeddingExtractor !== null) return embeddingExtractor
    if (!embeddingAvailable()) throw new Error('cam++ 声纹模型还没下载：无法提取说话人向量')
    const lib = ensureSherpa()
    embeddingExtractor = new lib.SpeakerEmbeddingExtractor({
      model: campplusModel,
      numThreads: 2,
      provider: 'cpu',
      debug: 0,
    })
    logger?.info?.('meeting-minutes: speaker embedding extractor loaded')
    return embeddingExtractor
  }

  /**
   * 计算一段 16k 单声道音频的声纹向量。
   * @param samples - Float32Array（[-1,1]）。
   * @returns Float32Array 或 null（太短/失败）。
   */
  function computeEmbedding(samples) {
    if (!embeddingAvailable()) return null
    if (!(samples instanceof Float32Array) || samples.length < SAMPLE_RATE * 0.4) return null
    const extractor = ensureEmbeddingExtractor()
    const stream = extractor.createStream()
    stream.acceptWaveform({ samples, sampleRate: SAMPLE_RATE })
    if (extractor.isReady(stream) !== true) return null
    const embedding = extractor.compute(stream)
    if (embedding instanceof Float32Array) return embedding
    if (Array.isArray(embedding)) return Float32Array.from(embedding)
    return null
  }

  /**
   * 给分离出来的每个说话片段算声纹向量（用于质量评分/同人合并）。
   * @param samples - 整段 16k 音频。
   * @param segments - `[{ speaker, start, end }]`。
   * @returns 同结构 + `embedding`（可能为 null）。
   */
  function extractTurnEmbeddings(samples, segments) {
    const rows = Array.isArray(segments) ? segments : []
    const result = []
    for (const segment of rows) {
      const start = Number(segment?.start)
      const end = Number(segment?.end)
      let embedding = null
      if (Number.isFinite(start) && Number.isFinite(end)) {
        const from = Math.max(0, Math.floor(start * SAMPLE_RATE))
        const to = Math.min(samples.length, Math.ceil(end * SAMPLE_RATE))
        if (to - from >= SAMPLE_RATE * 0.4) {
          try { embedding = computeEmbedding(samples.subarray(from, to)) } catch { embedding = null }
        }
      }
      result.push({ ...segment, embedding })
    }
    return result
  }

  function ensureRecognizer() {
    if (recognizer !== null) return recognizer
    if (!availableFor(language)) {
      throw new Error(`${LANGUAGE_TITLES[language]}识别模型还没下载：请到设置 → 模型配置里下载`)
    }
    const lib = ensureSherpa()
    const paths = modelPathsFor(language)
    // 普通话走 Paraformer，粤语走 Conformer-Yue（U2++ CTC）；两者用同一个
    // OfflineRecognizer 接口，只是 modelConfig 里的架构字段不同。
    const modelConfig = language === 'cantonese'
      ? {
        wenetCtc: { model: paths.model },
        tokens: paths.tokens,
        numThreads: 2,
        provider: 'cpu',
        debug: 0,
      }
      : {
        paraformer: { model: paths.model },
        tokens: paths.tokens,
        numThreads: 2,
        provider: 'cpu',
        debug: 0,
      }
    recognizer = new lib.OfflineRecognizer({
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig,
    })
    logger?.info?.(`meeting-minutes: ${language === 'cantonese' ? 'conformer-yue' : 'paraformer'} recognizer loaded`)
    return recognizer
  }

  /**
   * 取（或创建）一个说话人分离器。
   * @param overrides - `{ numClusters, threshold, numThreads }`；
   *   numClusters > 0 时强制聚成指定人数（远场录音自动聚类容易过度分割，实测能分出上百个「说话人」）。
   */
  function ensureDiarizer(overrides = {}) {
    if (!diarizationAvailable()) throw new Error('说话人分离模型还没下载：请到设置 → 模型配置里下载')
    const numClusters = Number(overrides.numClusters)
    const threshold = Number(overrides.threshold)
    const numThreads = Number(overrides.numThreads)
    const config = {
      numClusters: Number.isFinite(numClusters) && numClusters > 0 ? Math.round(numClusters) : -1,
      threshold: Number.isFinite(threshold) && threshold > 0 ? threshold : 0.5,
      numThreads: Number.isFinite(numThreads) && numThreads > 0 ? Math.round(numThreads) : 2,
    }
    const key = JSON.stringify(config)
    const cached = diarizers.get(key)
    if (cached !== undefined) return cached
    const lib = ensureSherpa()
    const instance = new lib.OfflineSpeakerDiarization({
      segmentation: { pyannote: { model: segmentationModel }, numThreads: config.numThreads, provider: 'cpu', debug: 0 },
      embedding: { model: campplusModel, numThreads: config.numThreads, provider: 'cpu', debug: 0 },
      clustering: { numClusters: config.numClusters, threshold: config.threshold },
      minDurationOn: 0.25,
      minDurationOff: 0.5,
    })
    diarizers.set(key, instance)
    logger?.info?.('meeting-minutes: speaker diarization loaded (pyannote + cam++, clusters=' + String(config.numClusters) + ', threshold=' + String(config.threshold) + ')')
    return instance
  }

  /**
   * 只做说话人分离（**不逐段识别文本**）：给已有转写补 S1/S2 标签时用，
   * 省掉重复 ASR（1 小时音频能省掉一两分钟）。
   * @param samples - 16k float32 样本。
   * @returns `{ speakers, lines: [{ speaker, start, end }] }`，speaker 形如 `S1`。
   */
  function diarizeSamples(samples, overrides = {}) {
    const engine = ensureDiarizer(overrides)
    const turns = engine.process(samples)
    const rows = []
    for (const turn of Array.isArray(turns) ? turns : []) {
      const start = Math.max(0, Number(turn.start) || 0)
      const end = Math.max(start, Number(turn.end) || start)
      if (end - start < 0.1) continue
      const index = Number(turn.speaker)
      const speaker = 'S' + String((Number.isFinite(index) ? index : 0) + 1)
      rows.push({ speaker, start, end })
    }
    // 合并同一说话人相邻且间隔很短的 turn，减少碎片
    const merged = []
    for (const row of rows) {
      const previous = merged[merged.length - 1]
      if (previous !== undefined && previous.speaker === row.speaker && row.start - previous.end <= 1.2) {
        previous.end = row.end
        continue
      }
      merged.push({ ...row })
    }
    const speakers = [...new Set(merged.map((row) => row.speaker))].length
    return { speakers, lines: merged }
  }

  /** 按音频文件路径做「只分离说话人」（不识别文本）。 */
  function diarizeFile(filePath, overrides = {}) {
    const { samples } = readAudioFile(filePath)
    return diarizeSamples(samples, overrides)
  }

  /** 识别一段 16k float32 样本。 */
  function recognizeSamples(samples) {
    const engine = ensureRecognizer()
    const stream = engine.createStream()
    stream.acceptWaveform({ samples, sampleRate: 16000 })
    engine.decode(stream)
    const result = engine.getResult(stream)
    return typeof result?.text === 'string' ? result.text.trim() : ''
  }

  /**
   * 转写一段 WAV（保持与内置引擎一致的返回形状）。
   * @param bytes - WAV Buffer。
   * @returns `{ text, audioSeconds, inferenceSeconds }`。
   */
  async function transcribeWav(bytes) {
    const started = Date.now()
    const decoded = decodeWavToSamples(bytes)
    const samples = to16k(decoded.samples, decoded.sampleRate)
    const audioSeconds = Math.round((samples.length / 16000) * 100) / 100
    const text = recognizeSamples(samples)
    if (text === '') throw new Error('语音识别没有识别出任何文字')
    return { text, audioSeconds, inferenceSeconds: Math.round((Date.now() - started) / 100) / 10 }
  }

  /**
   * 对整段音频做说话人分离 + 逐段识别。
   * @param samples - 16k float32 样本。
   * @returns `{ speakers, segments: [{ start, end, speaker, text }], text }`。
   */
  function transcribeWithSpeakers(samples) {
    const engine = ensureDiarizer()
    const segments = engine.process(samples)
    const rows = []
    for (const segment of Array.isArray(segments) ? segments : []) {
      const start = Math.max(0, Number(segment.start))
      const end = Math.max(start, Number(segment.end))
      const speakerIndex = Number(segment.speaker)
      const from = Math.floor(start * 16000)
      const to = Math.min(samples.length, Math.floor(end * 16000))
      if (to - from < 1600) continue
      const slice = samples.subarray(from, to)
      let text = ''
      try {
        text = recognizeSamples(slice)
      } catch {
        text = ''
      }
      if (text === '') continue
      rows.push({ start: Math.round(start * 10) / 10, end: Math.round(end * 10) / 10, speakerIndex: Number.isFinite(speakerIndex) ? speakerIndex : 0, text })
    }
    // 合并同一说话人相邻且间隔很短的段
    const merged = []
    for (const row of rows) {
      const previous = merged[merged.length - 1]
      if (previous !== undefined && previous.speakerIndex === row.speakerIndex && row.start - previous.end <= 1.2) {
        previous.end = row.end
        previous.text = `${previous.text}${/[。！？,，]$/.test(previous.text) ? '' : '，'}${row.text}`
        continue
      }
      merged.push({ ...row })
    }
    const label = (index) => `S${index + 1}`
    const speakers = [...new Set(merged.map((row) => row.speakerIndex))].sort((a, b) => a - b)
    const lines = merged.map((row) => ({ speaker: label(row.speakerIndex), text: row.text, start: row.start, end: row.end }))
    return {
      speakers: speakers.length,
      lines,
      text: lines.map((line) => `${line.speaker}：${line.text}`).join('\n'),
    }
  }

  /** 按文件路径做说话人分离 + 逐段识别。 */
  function transcribeFileWithSpeakers(filePath) {
    const { samples } = readAudioFile(filePath)
    return transcribeWithSpeakers(samples)
  }

  return {
    available,
    availableFor,
    languagesReady,
    anyAvailable,
    setLanguage,
    getLanguage,
    reset,
    diarizationAvailable,
    embeddingAvailable,
    computeEmbedding,
    extractTurnEmbeddings,
    transcribeWav,
    transcribeWithSpeakers,
    transcribeFileWithSpeakers,
    decodeWavToSamples,
    diarizeSamples,
    diarizeFile,
    readAudioFile,
  }
}
