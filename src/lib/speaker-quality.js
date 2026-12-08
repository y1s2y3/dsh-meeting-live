/**
 * 说话人分离质量评分（用于自动人数优选）。
 *
 * 思路：用每个说话片段的声纹向量（cam++ embedding）算两个信号——
 *   - intra：同一个人内部的平均相似度（越高说明没被拆碎）；
 *   - inter：不同人之间的平均相似度（越低说明分得开）。
 * 再加上短碎片比例、切换次数、人数这三项惩罚，得到一个可比的总分。
 *
 * 纯函数、无模型依赖，方便离线测试。
 *
 * @module dsh-meeting-live/speaker-quality
 */

/** 余弦相似度；任一向量为空或维度不一致时返回 0。 */
export function cosineSimilarity(left, right) {
  const a = left
  const b = right
  if (a === null || a === undefined || b === null || b === undefined) return 0
  if (a.length === 0 || b.length === 0 || a.length !== b.length) return 0
  let dot = 0
  let leftNorm = 0
  let rightNorm = 0
  for (let index = 0; index < a.length; index += 1) {
    const x = Number(a[index]) || 0
    const y = Number(b[index]) || 0
    dot += x * y
    leftNorm += x * x
    rightNorm += y * y
  }
  if (leftNorm === 0 || rightNorm === 0) return 0
  return dot / Math.sqrt(leftNorm * rightNorm)
}

/** 多个向量的平均（用于算说话人中心）；没有有效向量时返回 null。 */
export function averageVectors(vectors) {
  const list = (Array.isArray(vectors) ? vectors : [])
    .filter((item) => item !== null && item !== undefined && item.length > 0)
  if (list.length === 0) return null
  const dim = list[0].length
  const sum = new Array(dim).fill(0)
  for (const vector of list) {
    for (let index = 0; index < dim; index += 1) sum[index] += Number(vector[index]) || 0
  }
  return sum.map((value) => value / list.length)
}

function round(value) {
  return Math.round(value * 1000) / 1000
}

/**
 * 给一档分离结果打分。
 * @param turns - `[{ speaker, start, end, embedding? }]`（embedding 可缺省）。
 * @param options - `{ shortSegmentSeconds }`。
 * @returns `{ score, intra, inter, shortRatio, switchCount, speakers, turns, embedded }`。
 */
export function scoreTurns(turns, options = {}) {
  const rows = (Array.isArray(turns) ? turns : []).filter((turn) => turn && typeof turn.speaker === 'string' && turn.speaker !== '')
  const shortSegmentSeconds = Number(options.shortSegmentSeconds) > 0 ? Number(options.shortSegmentSeconds) : 2
  const embeddedRows = rows.filter((turn) => turn.embedding !== null && turn.embedding !== undefined && turn.embedding.length > 0)

  const bySpeaker = new Map()
  for (const turn of embeddedRows) {
    const list = bySpeaker.get(turn.speaker)
    if (list === undefined) bySpeaker.set(turn.speaker, [turn.embedding])
    else list.push(turn.embedding)
  }
  const centers = new Map()
  for (const [speaker, vectors] of bySpeaker) {
    const center = averageVectors(vectors)
    if (center !== null) centers.set(speaker, center)
  }

  let intraSum = 0
  let intraCount = 0
  for (const turn of embeddedRows) {
    const center = centers.get(turn.speaker)
    if (center === undefined) continue
    intraSum += cosineSimilarity(turn.embedding, center)
    intraCount += 1
  }
  const intra = intraCount > 0 ? intraSum / intraCount : 0

  const names = [...centers.keys()]
  let interSum = 0
  let interCount = 0
  for (let left = 0; left < names.length; left += 1) {
    for (let right = left + 1; right < names.length; right += 1) {
      interSum += cosineSimilarity(centers.get(names[left]), centers.get(names[right]))
      interCount += 1
    }
  }
  const inter = interCount > 0 ? interSum / interCount : 0

  const durations = rows
    .map((turn) => Number(turn.end) - Number(turn.start))
    .filter((value) => Number.isFinite(value) && value > 0)
  const shortRatio = durations.length > 0
    ? durations.filter((value) => value < shortSegmentSeconds).length / durations.length
    : 0

  let switchCount = 0
  for (let index = 1; index < rows.length; index += 1) {
    if (rows[index].speaker !== rows[index - 1].speaker) switchCount += 1
  }
  const speakers = new Set(rows.map((turn) => turn.speaker)).size

  // 人数过少（欠分割）或过多（过分割）都要扣分；短碎片多扣分。
  const speakerPenalty = (speakers > 6 ? 0.2 : 0) + (speakers <= 1 ? 0.3 : 0)
  const score = intra * 0.6 - inter * 0.4 - shortRatio * 0.2 - speakerPenalty

  return {
    score: round(score),
    intra: round(intra),
    inter: round(inter),
    shortRatio: round(shortRatio),
    switchCount,
    speakers,
    turns: rows.length,
    embedded: embeddedRows.length,
  }
}

/** 从多档候选里挑分数最高的一档（分数相同取人数更少的）。 */
export function chooseBestCandidate(candidates) {
  const list = (Array.isArray(candidates) ? candidates : []).filter((item) => item !== null && item !== undefined)
  if (list.length === 0) return null
  return list
    .slice()
    .sort((left, right) => {
      const leftScore = Number(left?.quality?.score) || -Infinity
      const rightScore = Number(right?.quality?.score) || -Infinity
      if (rightScore !== leftScore) return rightScore - leftScore
      return (Number(left?.quality?.speakers) || 0) - (Number(right?.quality?.speakers) || 0)
    })[0]
}
