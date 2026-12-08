/**
 * 离线测试：说话人分离「自动聚类崩溃」的补救策略。
 *
 * 背景：pyannote 自动聚类在远场/抢话/长音频上会过度分割（实测 65 分钟会议分出 213 人），
 * 而这种情况声纹质量往往也不可用，原来基于质量的「4/3 人优选」不会触发，结果把几十上百个
 * 错误标签回填进原文。本测试保证：
 *   ① 上次缓存就是崩溃结果（>12 人）时，自动模式直接按 6 人重算，不复用缓存；
 *   ② 用户明确指定人数时尊重指定，不强行改；
 *   ③ 自动模式先跑自动聚类，结果异常才按 6 人重跑；
 *   ④ 6 人重跑也救不回来时，直接报错保留原转写，不写几百个标签。
 *
 * 用法：node tests/smoke-diarize-fallback.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const serverFile = path.join(root, 'src', 'lib', 'server.js')
const { planDiarizeFallback } = await import(pathToFileURL(serverFile).href)

let failures = 0
function check(label, condition, detail) {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : '  ← ' + detail}`)
  if (!condition) failures += 1
}

// ① 缓存是崩溃结果（213 人），自动模式：直接按 6 人重算
const crashedCache = planDiarizeFallback({ requestedClusters: 0, cachedSpeakers: 213, autoSpeakers: true })
check('缓存 213 人 + 自动模式 → 直接按 6 人重算', crashedCache.clusters === 6,
  JSON.stringify(crashedCache))
check('崩溃结果给出明确中文说明', crashedCache.note.includes('213') && crashedCache.note.includes('6 人'),
  crashedCache.note)

// ② 用户明确指定人数：尊重指定（不因缓存异常改人数）
const forced = planDiarizeFallback({ requestedClusters: 4, cachedSpeakers: 213, autoSpeakers: false })
check('用户指定 4 人时不被缓存异常改写', forced.clusters === 0 && forced.note === '', JSON.stringify(forced))

// ③ 正常缓存（4 人）→ 不复用强制人数，照常自动
const normalCache = planDiarizeFallback({ requestedClusters: 0, cachedSpeakers: 4, autoSpeakers: true })
check('正常缓存（4 人）不触发补救', normalCache.clusters === 0 && normalCache.retry6 === true,
  JSON.stringify(normalCache))

// ④ 无缓存：自动模式先跑自动聚类（异常时才重跑），手动指定不重跑
const autoNoCache = planDiarizeFallback({ requestedClusters: 0, cachedSpeakers: 0, autoSpeakers: true })
check('无缓存 + 自动模式 → 先跑自动聚类（异常再按 6 人）', autoNoCache.clusters === 0 && autoNoCache.retry6 === true,
  JSON.stringify(autoNoCache))
const manualNoCache = planDiarizeFallback({ requestedClusters: 6, cachedSpeakers: 0, autoSpeakers: false })
check('无缓存 + 指定 6 人 → 不再追加重跑', manualNoCache.clusters === 0 && manualNoCache.retry6 === false,
  JSON.stringify(manualNoCache))

// 源码约束：三道保护都在
const source = fs.readFileSync(serverFile, 'utf8')
check('保护①：崩溃缓存不复用（自动模式）', source.includes('cachedOverSegmented'), '')
check('保护②：自动结果 >12 人按 6 人重跑', source.includes('diarize auto over-segmented'), '')
check('保护③：6 人重跑失败时报错、不写几百个标签', source.includes('明显过度分割'), '')
check('重跑结果写回缓存时记录实际人数', source.includes('numClusters: usedClusters'), '')

console.log(failures === 0 ? '\nALL DIARIZE FALLBACK CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
process.exit(failures === 0 ? 0 : 1)
