/**
 * 业务术语的「同音 / 近音」候选匹配。
 *
 * 思路：把术语和转写文本都转成**无声调拼音**，找出「读音相同或相近、但
 * 汉字不同」的片段，作为**纠错候选**提示给模型。只给候选、不自动替换，
 * 最终是否采纳由模型结合上下文判断。
 *
 * 为什么要拼音表：中文同音字极多，单靠模型记忆容易漏；用确定的读音匹配
 * 可以稳定发现「安置部 → 安质部」「巡捡 → 巡检」这类错误。
 *
 * 只处理纯汉字术语；英文缩写（APP、COC 等）不参与近音匹配。
 *
 * @module dsh-meeting-live/near-homophone
 */

import { PINYIN_SYLLABLES } from './pinyin-table.js'

/** 最多返回多少个候选（控制注入提示词的 token）。 */
export const MAX_HOMOPHONE_CANDIDATES = 20
/** 参与匹配的术语长度范围（字）。 */
export const MIN_TERM_LENGTH = 2
export const MAX_TERM_LENGTH = 6
/** 序列相似度阈值：低于该值不算候选。 */
export const CANDIDATE_SCORE_THRESHOLD = 0.82

/** 相近声母组（平翘舌、n/l、f/h、r/l）。 */
const SIMILAR_INITIALS = [
  new Set(['zh', 'z']),
  new Set(['ch', 'c']),
  new Set(['sh', 's']),
  new Set(['n', 'l']),
  new Set(['f', 'h']),
  new Set(['r', 'l']),
]
/** 相近韵母组（前后鼻音等）。 */
const SIMILAR_FINALS = [
  new Set(['en', 'eng']),
  new Set(['in', 'ing']),
  new Set(['an', 'ang']),
  new Set(['ian', 'iang']),
  new Set(['uan', 'uang']),
  new Set(['un', 'ong']),
  new Set(['ong', 'eng']),
]

/** 字 → 全部无声调读音（延迟构建）。 */
let charToSyllables = null
/** 只保留「纯汉字」的术语判断用。 */
const HANZI_RE = /^[\u4e00-\u9fff]+$/

/** 从音节里拆出声母与韵母。 */
function splitSyllable(syllable) {
  const text = String(syllable ?? '')
  const initials = ['zh', 'ch', 'sh']
  for (const initial of initials) {
    if (text.startsWith(initial)) return { initial, final: text.slice(initial.length) }
  }
  const head = text[0] ?? ''
  if ('bpmfdtnlgkhjqxrzcsyw'.includes(head)) return { initial: head, final: text.slice(1) }
  return { initial: '', final: text }
}

/** 两个字音的相似度（0~1）。1 表示无声调同音。 */
export function syllableScore(left, right) {
  if (left === '') return right === '' ? 1 : 0
  if (left === right) return 1
  const a = splitSyllable(left)
  const b = splitSyllable(right)
  let score = 0
  if (a.initial === b.initial) score += 0.5
  else if (SIMILAR_INITIALS.some((group) => group.has(a.initial) && group.has(b.initial))) score += 0.3
  if (a.final === b.final) score += 0.5
  else if (SIMILAR_FINALS.some((group) => group.has(a.final) && group.has(b.final))) score += 0.35
  else if (a.final !== '' && b.final !== '' && editDistance(a.final, b.final) === 1) score += 0.25
  return Math.min(1, score)
}

/** 两个词（等长）的读音相似度。 */
export function sequenceScore(left, right) {
  if (left.length === 0 || left.length !== right.length) return 0
  let total = 0
  for (let index = 0; index < left.length; index += 1) total += syllableScore(left[index], right[index])
  return total / left.length
}

/** Levenshtein 距离（只用于短韵母，规模很小）。 */
function editDistance(left, right) {
  const a = left
  const b = right
  if (a === b) return 0
  if (a === '') return b.length
  if (b === '') return a.length
  let previous = Array.from({ length: b.length + 1 }, (all, index) => index)
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i]
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    }
    previous = current
  }
  return previous[b.length]
}

/** 建立「字 → 读音数组」索引（只做一次）。 */
function ensureCharIndex() {
  if (charToSyllables !== null) return charToSyllables
  const map = new Map()
  for (const [syllable, chars] of Object.entries(PINYIN_SYLLABLES)) {
    for (const char of chars) {
      const list = map.get(char)
      if (list === undefined) map.set(char, [syllable])
      else if (!list.includes(syllable)) list.push(syllable)
    }
  }
  charToSyllables = map
  return map
}

/** 取一个字的全部读音；非汉字返回 []。 */
export function syllablesOf(char) {
  return ensureCharIndex().get(char) ?? []
}

/** 把文本转成读音数组：汉字 → 读音数组，非汉字 → 空数组。 */
export function toPinyinArray(text) {
  const result = []
  for (const char of String(text ?? '')) result.push(syllablesOf(char))
  return result
}

/** 文本是否全为汉字。 */
export function isAllHanzi(text) {
  return HANZI_RE.test(String(text ?? ''))
}

/** 取一组字的「主读音」（第一个读音），非汉字用空串占位。 */
function primaryPinyin(text) {
  const result = []
  for (const char of text) {
    const list = syllablesOf(char)
    result.push(list.length > 0 ? list[0] : '')
  }
  return result
}

/**
 * 在转写文本里找「疑似同音/近音错写」的业务术语候选。
 * @param transcript - 转写全文。
 * @param terms - 业务术语列表（如 effectiveTerms 的结果）。
 * @param options - `{ maxCandidates }`。
 * @returns `[{ wrong, right, count, score }]`：wrong 为文本中的写法，right 为术语正确写法。
 */
export function findHomophoneCandidates(transcript, terms, options = {}) {
  const source = typeof transcript === 'string' ? transcript : ''
  if (source === '') return []
  const maxCandidates = Number(options.maxCandidates) > 0
    ? Math.min(MAX_HOMOPHONE_CANDIDATES, Math.round(Number(options.maxCandidates)))
    : MAX_HOMOPHONE_CANDIDATES

  // 只保留纯汉字、长度合适的术语，去重。
  const seenTerms = new Set()
  const usefulTerms = []
  for (const raw of Array.isArray(terms) ? terms : []) {
    const term = String(raw ?? '').trim()
    if (term.length < MIN_TERM_LENGTH || term.length > MAX_TERM_LENGTH) continue
    if (!isAllHanzi(term)) continue
    if (seenTerms.has(term)) continue
    seenTerms.add(term)
    usefulTerms.push(term)
  }
  if (usefulTerms.length === 0) return []

  // 首字读音 → 术语列表，减少无效比较。
  const byFirstSyllable = new Map()
  const termPinyin = new Map()
  for (const term of usefulTerms) {
    const pinyin = primaryPinyin(term)
    termPinyin.set(term, pinyin)
    const first = pinyin[0]
    if (first === '') continue
    const list = byFirstSyllable.get(first)
    if (list === undefined) byFirstSyllable.set(first, [term])
    else list.push(term)
  }

  const chars = [...source]
  const pinyin = chars.map((char) => {
    const list = syllablesOf(char)
    return list.length > 0 ? list[0] : ''
  })

  const found = new Map()
  for (let start = 0; start < chars.length; start += 1) {
    if (pinyin[start] === '') continue
    for (let length = MIN_TERM_LENGTH; length <= MAX_TERM_LENGTH && start + length <= chars.length; length += 1) {
      const windowPinyin = pinyin.slice(start, start + length)
      if (windowPinyin.includes('')) break
      const candidates = byFirstSyllable.get(windowPinyin[0])
      if (candidates === undefined) continue
      const wrong = chars.slice(start, start + length).join('')
      for (const term of candidates) {
        if (term.length !== length) continue
        if (term === wrong) continue
        const score = sequenceScore(windowPinyin, termPinyin.get(term))
        if (score < CANDIDATE_SCORE_THRESHOLD) continue
        const key = wrong + '\u0000' + term
        const existing = found.get(key)
        if (existing === undefined) found.set(key, { wrong, right: term, count: 1, score })
        else existing.count += 1
      }
    }
  }

  return [...found.values()]
    .sort((left, right) => right.score - left.score || right.right.length - left.right.length || right.count - left.count)
    .slice(0, maxCandidates)
}
