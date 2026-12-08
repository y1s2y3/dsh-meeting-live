/**
 * 会议纪要插件 · 语音识别链路
 *
 * 宿主已经装了 `@deepseek-ai/dsh-experimental-speech-to-text`，它在 Cordis 里注册
 * 的服务名是 `speechToText`，本地 provider 是 `sensevoice-local`（SenseVoice）。
 * 这个模块把该服务的原始 snapshot 归一化成 CONTRACT.md 里的 `speech` 形状，
 * 并把「准备模型 → 按 100 秒切片 → 逐片识别 → 拼接文本」这串流程包成一个
 * 对 HTTP 路由与 agent 工具都友好的接口。
 *
 * 服务可能缺失（旧版本 / 未启用），所有入口都给出中文降级错误，而不是让
 * 未定义方法把调用方炸掉。
 *
 * @module dsh-meeting-live/asr
 */

import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, openSync, readFileSync, readdirSync, unlinkSync } from 'node:fs'
import { readFile, unlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { promisify } from 'node:util'

import { concatText, splitWav, toCanonicalWav, validateWav } from './audio.js'

const execFileAsync = promisify(execFile)

/** 宿主语音识别服务在 Cordis 里的注册名。 */
export const SPEECH_SERVICE = 'speechToText'

/**
 * 提供 `speechToText` 服务的官方组件包名。
 *
 * 该组件**不在**桌面端的默认模板里，只存在于 profile 的启用清单
 * （`dsh.profile.bundles`）。桌面端大版本升级、或升级失败后走「恢复模式 →
 * 重置」时，它会被整条摘掉且不进「已停用」台账——表现为语音识别突然不可用，
 * 但模型文件仍在本机。诊断函数据此给出可执行的修复提示。
 */
const SPEECH_BUNDLE = '@deepseek-ai/dsh-experimental-voice-input-bundle'

/** provider 默认上限：4MB ≈ 131 秒 16kHz 单声道 PCM16。 */
export const DEFAULT_MAX_AUDIO_BYTES = 4 * 1024 * 1024

/** 面板展示用的默认单次识别时长上限（秒）。 */
export const DEFAULT_MAX_DURATION_SECONDS = 300

/** 这些 phase 表示模型已经可用。 */
export const READY_PHASES = new Set(['ready', 'standby'])

/** 超过这个秒数的音频先切片再识别。 */
const DEFAULT_SEGMENT_SECONDS = 100

/** 排队准备模型时轮询 snapshot 的间隔。 */
const DEFAULT_POLL_MS = 1500

/** 准备模型的最长等待时间：10 分钟。 */
const DEFAULT_PREPARE_TIMEOUT_MS = 10 * 60 * 1000

/** macOS 自带的音频转换器；它把 mp3/m4a/mp4/aac 等转成 16k 单声道 PCM16。 */
const AFCONVERT = '/usr/bin/afconvert'

/** ffmpeg 探测结果缓存（Windows / Linux 上用它替代 macOS 的 afconvert）。 */
let ffmpegProbed = false
let ffmpegPath = null

/** 常见 ffmpeg 位置：环境变量 → PATH → winget → Homebrew/系统目录。 */
function ffmpegCandidates() {
  const list = []
  const fromEnv = process.env.FFMPEG_PATH
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') list.push(fromEnv.trim())
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA ?? ''
    if (local !== '') {
      list.push(join(local, 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe'))
      try {
        const packages = join(local, 'Microsoft', 'WinGet', 'Packages')
        for (const name of readdirSync(packages)) {
          if (!String(name).toLowerCase().includes('ffmpeg')) continue
          const stack = [join(packages, name)]
          while (stack.length > 0) {
            const current = stack.pop()
            let entries = []
            try {
              entries = readdirSync(current, { withFileTypes: true })
            } catch {
              continue
            }
            for (const entry of entries) {
              const full = join(current, entry.name)
              if (entry.isFile() && entry.name.toLowerCase() === 'ffmpeg.exe') list.push(full)
              else if (entry.isDirectory() && current.split(sep).length < 8) stack.push(full)
            }
          }
        }
      } catch {
        // winget 目录不存在是正常情况
      }
    }
    list.push('C:/ffmpeg/bin/ffmpeg.exe', 'C:/Program Files/ffmpeg/bin/ffmpeg.exe')
  } else {
    list.push('/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg')
  }
  list.push('ffmpeg')
  return list
}

/**
 * 运行一个外部命令并等待退出码。stdio 全部走忽略/文件，避免在受限环境里
 * 因命名管道不可用而失败；失败时把 stderr（最后几行）带进错误信息。
 */
function runTool(command, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const stderrFile = join(tmpdir(), `dsh-asr-tool-${process.pid}-${randomUUID()}.log`)
    let fd = null
    try {
      fd = openSync(stderrFile, 'w')
    } catch {
      fd = null
    }
    let child
    try {
      child = spawn(command, args, {
        stdio: ['ignore', 'ignore', fd === null ? 'ignore' : fd],
        windowsHide: true,
      })
    } catch (error) {
      if (fd !== null) {
        try { closeSync(fd) } catch { /* ignore */ }
      }
      reject(error instanceof Error ? error : new Error(String(error)))
      return
    }
    let settled = false
    let timer = null
    const finish = (failure) => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      let detail = ''
      try {
        detail = readFileSync(stderrFile, 'utf8').trim().split(/\r?\n/).slice(-3).join(' ')
      } catch {
        detail = ''
      }
      try {
        if (fd !== null) closeSync(fd)
      } catch { /* ignore */ }
      try {
        unlinkSync(stderrFile)
      } catch { /* ignore */ }
      if (failure === null) {
        resolve(detail)
        return
      }
      const message = typeof failure === 'string' ? failure : String(failure?.message ?? failure)
      reject(new Error(detail === '' ? message : `${message}（${detail}）`))
    }
    timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
      finish('转换超时')
    }, timeoutMs)
    child.on('error', (error) => finish(error))
    child.on('exit', (code) => finish(code === 0 ? null : `ffmpeg 退出码 ${code}`))
  })
}

/** 找到可用的 ffmpeg；找不到返回 null（结果缓存）。 */
export async function findFfmpeg() {
  if (ffmpegProbed) return ffmpegPath
  ffmpegProbed = true
  for (const candidate of ffmpegCandidates()) {
    if (candidate !== 'ffmpeg' && !existsSync(candidate)) continue
    try {
      await runTool(candidate, ['-version'], 15_000)
      ffmpegPath = candidate
      return candidate
    } catch {
      // 换下一个候选
    }
  }
  ffmpegPath = null
  return null
}

/** 提取 Error 的可读文本。 */
function errorMessage(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

/** 构造与 DOM 语义一致的取消错误。 */
function createAbortError(message = '已取消语音识别') {
  const error = new Error(message)
  error.name = 'AbortError'
  error.code = 'ABORT_ERR'
  return error
}

/** 已取消则立刻抛错。 */
function throwIfAborted(signal) {
  if (signal?.aborted) throw createAbortError()
}

/**
 * 等待一段时间；传了 AbortSignal 时可以提前结束。
 * 用 setTimeout + clearTimeout（不依赖 ctx.timer），避免宿主定时器实现差异。
 * @param ms - 毫秒。
 * @param signal - 可选取消信号。
 */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError())
      return
    }
    let timer = null
    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      signal?.removeEventListener?.('abort', onAbort)
    }
    const onAbort = () => {
      cleanup()
      reject(createAbortError())
    }
    timer = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

/** 取一个合法的有限数字，否则用默认值。 */
function numberOr(value, fallback, minimum = 0) {
  return typeof value === 'number' && Number.isFinite(value) && value >= minimum ? value : fallback
}

/** 归一化一个 provider 的 preparation 信息。 */
function normalizeProvider(provider) {
  const preparation = provider?.preparation ?? {}
  const id = typeof provider?.id === 'string' ? provider.id : String(provider?.id ?? '')
  return {
    id,
    name: typeof provider?.name === 'string' && provider.name !== '' ? provider.name : id || '未命名',
    location: typeof provider?.location === 'string' ? provider.location : null,
    languages: Array.isArray(provider?.languages) ? provider.languages.map(String) : [],
    phase: typeof preparation.phase === 'string' ? preparation.phase : 'unprepared',
    progress: {
      resource: typeof preparation.resource === 'string' ? preparation.resource : null,
      completedBytes: Number.isFinite(preparation.completedBytes) ? preparation.completedBytes : 0,
      totalBytes: Number.isFinite(preparation.totalBytes) ? preparation.totalBytes : 0,
    },
    message: typeof preparation.message === 'string' ? preparation.message : null,
  }
}

/** 归一化 selection。 */
function normalizeSelection(raw) {
  const selection = raw?.selection ?? {}
  return {
    providerId:
      typeof selection.providerId === 'string' && selection.providerId !== ''
        ? selection.providerId
        : null,
    language:
      typeof selection.language === 'string' && selection.language !== ''
        ? selection.language
        : 'zh',
  }
}

/** 把任意字节容器归一成 Uint8Array；不合规的交给 validateWav 报中文错。 */
function asAudioBytes(value) {
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  return value
}

/** 保留三位小数，避免多片累加出现 99.999999999 这类噪声。 */
function round3(value) {
  return Math.round(value * 1000) / 1000
}

/**
 * 创建语音识别门面。
 *
 * @param options - `{ ctx, config }`；`ctx.get('speechToText')` 返回宿主服务。
 *   config 可覆盖：`maxAudioBytes`、`maxDurationSeconds`、`segmentSeconds`、
 *   `pollMs`、`prepareTimeoutMs`。
 * @returns `{ status, prepare, transcribeWav, transcribeFile }`。
 */
export function createAsr({ ctx, config = {} } = {}) {
  if (ctx === null || ctx === undefined || typeof ctx.get !== 'function') {
    throw new Error('createAsr 需要 Cordis 上下文（ctx.get）')
  }

  const maxAudioBytes = numberOr(config?.maxAudioBytes, DEFAULT_MAX_AUDIO_BYTES, 1)
  const maxDurationSeconds = numberOr(config?.maxDurationSeconds, DEFAULT_MAX_DURATION_SECONDS, 1)
  const segmentSeconds = numberOr(config?.segmentSeconds, DEFAULT_SEGMENT_SECONDS, 1)
  const pollMs = numberOr(config?.pollMs, DEFAULT_POLL_MS, 100)
  const prepareTimeoutMs = numberOr(config?.prepareTimeoutMs, DEFAULT_PREPARE_TIMEOUT_MS, 1000)

  /** 读取宿主服务；缺失或 ctx.get 抛错都当作没有服务。 */
  function service() {
    try {
      return ctx.get(SPEECH_SERVICE) ?? null
    } catch {
      return null
    }
  }

  /**
   * 诊断「语音识别服务为什么没起来」。
   *
   * 最常见原因：桌面端升级 / 恢复模式重置把语音输入组件从 profile 的启用清单
   * 里摘掉了。此时服务不注册、但模型文件还在本机，重启也没用，用户只能看到
   * 一句「不可用」。这里读各 profile 的 manifest 判断，并给出可执行的修复提示。
   *
   * @returns `{ profilePath, hint }`；判断不了时返回 null。
   */
  function diagnoseSpeechServiceMissing() {
    try {
      const configuredHome = process.env.DSH_HOME
      const home =
        typeof configuredHome === 'string' && configuredHome.trim() !== ''
          ? configuredHome.trim()
          : join(homedir(), '.dsh')
      const profilesDir = join(home, 'profiles')
      if (!existsSync(profilesDir)) return null
      for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const manifest = join(profilesDir, entry.name, 'package.json')
        if (!existsSync(manifest)) continue
        let bundles = []
        try {
          const parsed = JSON.parse(readFileSync(manifest, 'utf8'))
          const list = parsed?.dsh?.profile?.bundles
          bundles = Array.isArray(list) ? list : []
        } catch {
          continue
        }
        // 只诊断「已配置且在用」的 profile，跳过空清单的模板。
        if (bundles.length === 0) continue
        if (bundles.includes(SPEECH_BUNDLE)) continue
        return {
          profilePath: manifest,
          hint:
            `语音识别组件被禁用了（通常是桌面端升级或「恢复模式 → 重置」把它从启用清单摘掉，` +
            `组件不会出现在「已停用」列表里，所以很难发现）。修复：把 "${SPEECH_BUNDLE}" 加回 ` +
            `${manifest} 的 dsh.profile.bundles，然后完全退出并重启桌面端；` +
            `模型文件还在本机，不用重新下载。`,
        }
      }
    } catch {
      // 诊断本身失败时不影响主流程，退回通用文案
    }
    return null
  }

  /** 构造契约里的不可用 speech 形状；`extra` 可带诊断字段。 */
  function unavailable(error, extra = {}) {
    return {
      available: false,
      error,
      ...extra,
      providers: [],
      selection: { providerId: null, language: 'zh' },
      maxAudioBytes: 0,
      maxDurationSeconds: 0,
    }
  }

  /** 服务缺失时统一抛这个错（附带可执行的修复提示）。 */
  function requireService() {
    const speech = service()
    if (speech === null) {
      const diagnosis = diagnoseSpeechServiceMissing()
      const suffix = diagnosis === null ? '' : `\n${diagnosis.hint}`
      throw new Error(`本机语音识别服务未启用，无法转写音频${suffix}`)
    }
    return speech
  }

  /**
   * 选中本次要用的 provider：显式指定优先，其次 snapshot.selection，最后第一个。
   * @param current - status() 结果。
   * @param requested - 调用方显式指定的 id。
   */
  function pickProviderId(current, requested) {
    const requestedId = typeof requested === 'string' && requested.trim() !== '' ? requested.trim() : null
    if (requestedId !== null) {
      if (!current.providers.some((provider) => provider.id === requestedId)) {
        throw new Error(`未找到语音识别 provider：${requestedId}`)
      }
      return requestedId
    }
    const selected = current.selection.providerId
    if (selected !== null && current.providers.some((provider) => provider.id === selected)) {
      return selected
    }
    if (current.providers.length === 0) throw new Error('没有可用的语音识别 provider')
    return current.providers[0].id
  }

  /**
   * 归一化的语音识别状态，形状见 CONTRACT.md 的 `speech` 字段。
   * @returns `{ available, error, providers, selection, maxAudioBytes, maxDurationSeconds }`
   */
  function status() {
    const speech = service()
    if (speech === null) {
      const diagnosis = diagnoseSpeechServiceMissing()
      if (diagnosis !== null) {
        return unavailable('语音识别组件未启用', {
          reason: 'speech-bundle-disabled',
          hint: diagnosis.hint,
          profilePath: diagnosis.profilePath,
        })
      }
      return unavailable('本机语音识别服务未启用')
    }

    let snapshot
    try {
      if (typeof speech.snapshot !== 'function') {
        throw new Error('服务缺少 snapshot 方法')
      }
      snapshot = speech.snapshot()
    } catch (error) {
      return unavailable(`读取语音识别服务状态失败：${errorMessage(error)}`)
    }

    const providers = (Array.isArray(snapshot?.providers) ? snapshot.providers : []).map(
      normalizeProvider,
    )
    if (providers.length === 0) return unavailable('本机语音识别服务未启用')

    return {
      available: true,
      error: null,
      providers,
      selection: normalizeSelection(snapshot),
      maxAudioBytes,
      maxDurationSeconds,
    }
  }

  /**
   * 触发本地模型准备（下载/加载）。不等待完成——进度由 status() 轮询观察。
   * @param providerId - 可选，指定 provider；缺省用当前选择。
   * @returns 触发后的最新 status()。
   */
  function prepare(providerId) {
    const speech = requireService()
    if (typeof speech.prepare !== 'function') {
      throw new Error('当前版本语音识别服务不支持准备模型（缺少 prepare 方法）')
    }
    const current = status()
    if (current.available !== true) throw new Error(current.error ?? '本机语音识别服务未启用')
    const id = pickProviderId(current, providerId)
    let pending
    try {
      pending = speech.prepare(id)
    } catch (error) {
      throw new Error(`触发语音识别模型准备失败：${errorMessage(error)}`)
    }
    // prepare 可能返回 Promise；不阻塞调用方，但必须接住 rejection 以免变成
    // unhandled rejection（真正的失败会体现在下一次 snapshot.phase 上）。
    if (pending !== null && typeof pending?.then === 'function') {
      pending.catch(() => undefined)
    }
    return status()
  }

  /**
   * 等到指定 provider 可用；必要时先触发 prepare，再每 pollMs 轮询一次。
   * @param speech - 宿主服务。
   * @param requestedId - 调用方显式指定的 provider id。
   * @param signal - 可选 AbortSignal。
   * @returns 最终使用的 provider id。
   */
  async function ensureReady(speech, requestedId, signal) {
    throwIfAborted(signal)
    let current = status()
    if (current.available !== true) {
      throw new Error(current.error ?? '本机语音识别服务未启用')
    }
    const id = pickProviderId(current, requestedId)

    const findProvider = (snapshot) => snapshot.providers.find((provider) => provider.id === id)
    let provider = findProvider(current)
    if (provider === undefined) throw new Error(`未找到语音识别 provider：${id}`)
    if (READY_PHASES.has(provider.phase)) return id
    if (provider.phase === 'failed') {
      throw new Error(`语音识别模型准备失败：${provider.message ?? '未知原因'}`)
    }

    prepare(id)
    const deadline = Date.now() + prepareTimeoutMs
    while (true) {
      if (Date.now() >= deadline) {
        throw new Error(
          `语音识别模型准备超时（${Math.round(prepareTimeoutMs / 1000)} 秒内未就绪）`,
        )
      }
      await sleep(pollMs, signal)
      throwIfAborted(signal)
      current = status()
      if (current.available !== true) {
        throw new Error(current.error ?? '本机语音识别服务未启用')
      }
      provider = findProvider(current)
      if (provider === undefined) {
        throw new Error(`语音识别 provider 在准备过程中消失：${id}`)
      }
      if (READY_PHASES.has(provider.phase)) return id
      if (provider.phase === 'failed') {
        throw new Error(`语音识别模型准备失败：${provider.message ?? '未知原因'}`)
      }
    }
  }

  /**
   * 识别一段 WAV（16kHz 单声道 PCM16）。超过 segmentSeconds（默认 100 秒）会
   * 先切片，再逐片 resolve + transcribe，最后用 concatText 拼接。
   *
   * @param bytes - WAV 字节（Uint8Array / Buffer / ArrayBuffer）。
   * @param options - `{ language='zh', providerId?, signal? }`。
   * @returns `{ text, audioSeconds, inferenceSeconds }`。
   */
  async function transcribeWav(bytes, options = {}) {
    const { language, providerId } = options
    // The speech service contract requires an AbortSignal; a caller that does
    // not pass one still gets a live, never-aborted signal instead of crashing
    // inside the provider.
    const signal = options.signal ?? new AbortController().signal
    const finalLanguage = typeof language === 'string' && language !== '' ? language : 'zh'
    const audio = asAudioBytes(bytes)
    const info = validateWav(audio)
    if (info.samples === 0) throw new Error('音频为空：没有可识别的采样数据')

    const speech = requireService()
    const id = await ensureReady(speech, providerId, signal)
    if (typeof speech.resolve !== 'function' || typeof speech.transcribe !== 'function') {
      throw new Error('当前版本语音识别服务不支持转写（缺少 resolve/transcribe 方法）')
    }

    // Rebuild a canonical 44-byte header before the provider sees it: macOS
    // afconvert and some recorders add LIST/FLLR chunks that our own validator
    // tolerates but the native recognizer's wave reader rejects.
    const canonical = toCanonicalWav(audio)
    const slices = info.seconds > segmentSeconds ? splitWav(canonical, segmentSeconds) : [canonical]
    const texts = []
    let audioSeconds = 0
    let inferenceSeconds = 0

    for (let index = 0; index < slices.length; index += 1) {
      throwIfAborted(signal)
      const slice = slices[index]
      let spec
      try {
        spec = await speech.resolve({ audio: slice, language: finalLanguage, providerId: id })
      } catch (error) {
        throw new Error(
          `语音识别准备失败（第 ${index + 1}/${slices.length} 段）：${errorMessage(error)}`,
        )
      }
      if (spec === null || spec === undefined) {
        throw new Error(`语音识别服务没有返回可用的转写规格（第 ${index + 1}/${slices.length} 段）`)
      }
      let result
      try {
        result = await speech.transcribe(spec, signal)
      } catch (error) {
        if (error?.name === 'AbortError') throw error
        throw new Error(
          `语音识别失败（第 ${index + 1}/${slices.length} 段）：${errorMessage(error)}`,
        )
      }
      if (typeof result?.text === 'string') texts.push(result.text)
      const reported = Number(result?.audioSeconds)
      // provider 没报时长时用切片自身时长兜底，保证会议文档里的秒数不丢。
      audioSeconds += Number.isFinite(reported) && reported >= 0
        ? reported
        : validateWav(slice).seconds
      const inferred = Number(result?.inferenceSeconds)
      if (Number.isFinite(inferred) && inferred >= 0) inferenceSeconds += inferred
    }

    let text = ''
    try {
      // concatText 会丢掉空片段、去掉相邻重复句；全空时它抛错，这里转成更友好的提示。
      text = concatText(texts)
    } catch {
      text = ''
    }
    if (text === '') throw new Error('语音识别没有识别出任何文字')

    return {
      text,
      audioSeconds: round3(audioSeconds),
      inferenceSeconds: round3(inferenceSeconds),
    }
  }

  /**
   * 用系统自带的转码器把任意音频文件转成 16k 单声道 PCM16 WAV。
   * macOS 用 afconvert；Windows / Linux 用 ffmpeg（腾讯会议的 mp4/m4a 录制
   * 在 Windows 上就靠它转成可识别 WAV）。
   */
  async function convertToWav(input, output) {
    if (process.platform === 'darwin') {
      try {
        await execFileAsync(
          AFCONVERT,
          ['-f', 'WAVE', '-d', 'LEI16@16000', '-c', '1', input, output],
          { timeout: 120_000, maxBuffer: 1024 * 1024 },
        )
        return
      } catch (error) {
        if (error?.code === 'ENOENT') {
          // 没有 afconvert 时回退 ffmpeg（例如 Linux 子系统）
        } else if (error?.killed === true) {
          throw new Error('音频转换超时')
        } else {
          const stderr = typeof error?.stderr === 'string' ? error.stderr.trim() : ''
          const detail = [errorMessage(error), stderr].filter((part) => part !== '').join(' ')
          throw new Error(`音频转换失败：${detail}（支持 wav/mp3/m4a/mp4/aac）`)
        }
      }
    }
    const ffmpeg = await findFfmpeg()
    if (ffmpeg === null) {
      throw new Error('未找到音频转换工具 ffmpeg，无法转换该音频文件（Windows 请安装 ffmpeg 或设置 FFMPEG_PATH）')
    }
    try {
      await runTool(
        ffmpeg,
        ['-y', '-hide_banner', '-loglevel', 'error', '-i', input, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', output],
        180_000,
      )
    } catch (error) {
      throw new Error(`音频转换失败：${errorMessage(error)}（支持 wav/mp3/m4a/mp4/aac）`)
    }
  }

  /**
   * 识别一个本地音频文件。已经是合格的 16k 单声道 PCM16 WAV 就直接用，
   * 否则先转成临时 WAV（os.tmpdir 下唯一文件，finally 删除）。
   *
   * @param path - 音频文件绝对路径（wav/mp3/m4a/mp4/aac 等）。
   * @param options - `{ language='zh', providerId?, signal? }`。
   * @returns `{ text, audioSeconds, inferenceSeconds }`。
   */
  async function transcribeFile(path, options = {}) {
    const { language, providerId, signal } = options
    if (typeof path !== 'string' || path.trim() === '') {
      throw new Error('音频文件路径不能为空')
    }
    const file = path.trim()

    let bytes
    try {
      bytes = await readFile(file)
    } catch (error) {
      if (error?.code === 'ENOENT') throw new Error(`音频文件不存在：${file}`)
      throw new Error(`读取音频文件失败：${errorMessage(error)}`)
    }

    try {
      // 标准 16k 单声道 PCM16：直接用原字节。
      validateWav(bytes)
    } catch {
      // 先试着只重写头：WAVE_FORMAT_EXTENSIBLE(PCM) 很常见（afconvert 的输出
      // 就是），这种文件只差一个头，不必再转码一次。
      let normalized = null
      try {
        normalized = toCanonicalWav(bytes)
        validateWav(normalized)
      } catch {
        normalized = null
      }
      if (normalized !== null) {
        bytes = normalized
      } else {
        // 采样率/编码不对（mp3、m4a、44.1kHz wav 等），交给 afconvert 转成临时 WAV。
        const output = join(tmpdir(), `dsh-asr-${process.pid}-${randomUUID()}.wav`)
        try {
          await convertToWav(file, output)
          const converted = await readFile(output)
          try {
            // afconvert 写的是 extensible 头，再规范成标准 PCM。
            bytes = toCanonicalWav(converted)
            validateWav(bytes)
          } catch (error) {
            throw new Error(
              `音频转换失败：转换结果不是 16kHz 单声道 PCM16 WAV（${errorMessage(error)}）`,
            )
          }
        } finally {
          // 无论转码成功与否都清理临时文件；文件可能根本没被创建。
          try {
            await unlink(output)
          } catch {
            /* 临时文件不存在时忽略 */
          }
        }
      }
    }

    return transcribeWav(bytes, { language, providerId, signal })
  }

  return { status, prepare, transcribeWav, transcribeFile }
}
