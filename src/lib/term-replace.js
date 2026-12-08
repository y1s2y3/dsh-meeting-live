/**
 * 「两步分治」纠错链路的第二步：用**规则**做术语替换（不经模型）。
 *
 * 第一步由 LLM 只补标点/断句（严格校验：一个汉字都不许改）；第二步在这里
 * 把「读音完全一致、长度 ≥3、且右侧是术语表里的正确写法」的错写确定性地替换掉。
 * 这样术语纠错可追溯、不会加词、也不会把 2 字人名（如「安例」）误改成机构名。
 *
 * @module dsh-meeting-live/term-replace
 */

const HANZI_RE = /[\u4e00-\u9fff]/

/** 输出中的汉字序列是否只是原文的子序列（只允许删除，不允许替换/新增）。 */
export function isHanziSubsequence(original, output) {
  const source = [...String(original ?? '')].filter((char) => HANZI_RE.test(char))
  const result = [...String(output ?? '')].filter((char) => HANZI_RE.test(char))
  if (result.length === 0) return source.length === 0
  let cursor = 0
  for (const char of result) {
    while (cursor < source.length && source[cursor] !== char) cursor += 1
    if (cursor >= source.length) return false
    cursor += 1
  }
  return true
}

/**
 * 用同音候选做术语替换。
 * @param text - 第一步（补标点）之后的文本。
 * @param candidates - `findHomophoneCandidates` 的结果 `[{ wrong, right, score, count }]`。
 * @param terms - 业务术语表（只有右侧是术语表中的词才替换）。
 * @param options - `{ minLength }`：默认 3（2 字同音词误伤风险高，默认不替换）。
 * @returns `{ text, applied: [{ wrong, right, count }] }`。
 */
export function applyTermReplacements(text, candidates, terms, options = {}) {
  const minLength = Number(options.minLength) > 0 ? Number(options.minLength) : 3
  const source = String(text ?? '')
  if (source === '') return { text: source, applied: [] }
  const termSet = new Set((Array.isArray(terms) ? terms : []).map((term) => String(term)))
  const list = (Array.isArray(candidates) ? candidates : [])
    .filter((candidate) => candidate !== null && candidate !== undefined)
    .filter((candidate) => typeof candidate.wrong === 'string' && typeof candidate.right === 'string')
    .filter((candidate) => candidate.wrong !== '' && candidate.wrong !== candidate.right)
    .filter((candidate) => candidate.wrong.length >= minLength)
    // 只替换「读音完全一致」的候选（score=1 表示无声调同音）。
    .filter((candidate) => Number(candidate.score) === 1)
    .filter((candidate) => termSet.has(candidate.right))
    .filter((candidate) => !termSet.has(candidate.wrong))
    // 长的先替换，避免短词把长词拆坏。
    .sort((left, right) => right.wrong.length - left.wrong.length)

  let result = source
  const applied = []
  for (const candidate of list) {
    if (!result.includes(candidate.wrong)) continue
    const parts = result.split(candidate.wrong)
    result = parts.join(candidate.right)
    applied.push({ wrong: candidate.wrong, right: candidate.right, count: parts.length - 1 })
  }
  return { text: result, applied }
}
