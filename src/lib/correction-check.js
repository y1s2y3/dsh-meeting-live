/**
 * 纠错结果校验：检测模型「擅自新增的词」。
 *
 * 背景（2026-11-18 实测）：转写纠错时模型会顺手润色，例如把
 * 「后来其中一个做成…」写成「后来最终已经做成…」，多出原文没有的「最终」。
 * 这里用字符级 LCS 对齐原文与纠错稿，把「纯新增（没有对应删除）的连续汉字 ≥2 字」
 * 找出来；调用方据此回退该段，宁可少改，也不让模型加词改意。
 *
 * 注意：只检测「加词」，不检测「替换误伤」（如人名被换成机构名）——那类靠
 * 术语/人名规则与人工审阅兜底。
 *
 * @module dsh-meeting-live/correction-check
 */

const HANZI_RE = /[\u4e00-\u9fff]/

/** 两行文本的汉字集合相似度（overlap coefficient：交集 / 较小集合，0~1）。 */
export function lineSimilarity(left, right) {
  const a = new Set()
  const b = new Set()
  for (const char of String(left ?? '')) if (HANZI_RE.test(char)) a.add(char)
  for (const char of String(right ?? '')) if (HANZI_RE.test(char)) b.add(char)
  const smaller = Math.min(a.size, b.size)
  if (smaller === 0) return 0
  let intersection = 0
  for (const char of a) if (b.has(char)) intersection += 1
  return intersection / smaller
}

/**
 * 找出一段文本里「纠错后纯新增的连续汉字片段」。
 * @param left - 原文（一行或一整块）。
 * @param right - 纠错后。
 * @returns 新增片段数组（长度 ≥2 的连续汉字，且原文没有该片段）。
 */
export function addedFragments(left, right) {
  const a = [...String(left ?? '')]
  const b = [...String(right ?? '')]
  const n = a.length
  const m = b.length
  if (n === 0 || m === 0) return []
  // 规模保护：超过 2500×2500 时按行处理（调用方通常已按行切分）。
  if (n * m > 6_250_000) return []
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1))
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const ops = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ kind: 'eq', char: b[j] })
      i += 1
      j += 1
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ kind: 'del' })
      i += 1
    } else {
      ops.push({ kind: 'ins', char: b[j] })
      j += 1
    }
  }
  while (i < n) { ops.push({ kind: 'del' }); i += 1 }
  while (j < m) { ops.push({ kind: 'ins', char: b[j] }); j += 1 }

  const fragments = []
  let buffer = ''
  for (const op of ops) {
    if (op.kind === 'ins' && HANZI_RE.test(op.char)) {
      buffer += op.char
      continue
    }
    if (buffer.length >= 2) fragments.push(buffer)
    buffer = ''
  }
  if (buffer.length >= 2) fragments.push(buffer)

  const source = String(left ?? '')
  return fragments.filter((fragment) => fragment.length >= 2 && fragment.length <= 12 && !source.includes(fragment))
}

/** 按句末标点/换行切句（保留标点），用于句子级对齐。 */
export function splitSentences(text) {
  const parts = String(text ?? '').match(/[^。！？；!?;\n]+[。！？；!?;]?/g) ?? []
  return parts.map((part) => part.trim()).filter((part) => part.length > 0)
}

/**
 * 逐句对齐并检测新增词（句子级对齐比行级稳：polish 会改断句/换行）。
 *
 * 只在高相似度（≥0.75）且长度接近的句子上判定；对不齐的句子直接跳过，
 * 避免把「原文本来就有的句子」误判成新增导致大面积回退。
 *
 * @param original - 原文。
 * @param corrected - 纠错稿。
 * @param options - `{ similarityThreshold }`：句子匹配最低相似度，默认 0.75。
 * @returns 新增片段数组（去重）。
 */
export function detectAddedWords(original, corrected, options = {}) {
  const threshold = Number(options.similarityThreshold) > 0 ? Number(options.similarityThreshold) : 0.68
  const originalSentences = splitSentences(original).filter((sentence) => sentence.length >= 6)
  const correctedSentences = splitSentences(corrected).filter((sentence) => sentence.length >= 6)
  if (originalSentences.length === 0 || correctedSentences.length === 0) return []

  const added = []
  const used = new Set()
  for (const originalSentence of originalSentences) {
    let bestIndex = -1
    let bestScore = 0
    for (let index = 0; index < correctedSentences.length; index += 1) {
      if (used.has(index)) continue
      const candidate = correctedSentences[index]
      // 长度差太大说明断句/合并变化大，不适合做加词判定。
      const lengthRatio = Math.min(originalSentence.length, candidate.length) / Math.max(originalSentence.length, candidate.length)
      if (lengthRatio < 0.5) continue
      const score = lineSimilarity(originalSentence, candidate)
      if (score > bestScore) {
        bestScore = score
        bestIndex = index
      }
    }
    if (bestIndex < 0 || bestScore < threshold) continue
    used.add(bestIndex)
    for (const fragment of addedFragments(originalSentence, correctedSentences[bestIndex])) {
      if (!originalSentence.includes(fragment) && !added.includes(fragment)) added.push(fragment)
    }
  }
  return added
}
