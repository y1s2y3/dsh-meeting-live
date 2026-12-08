/**
 * 离线测试：说话人分离质量评分与自动人数优选
 *   - cosineSimilarity / averageVectors
 *   - scoreTurns：好分离（同人集中、异人分开）分数高；同一人被拆碎时分数低
 *   - 短碎片、人数过多会扣分
 *   - chooseBestCandidate 选最高分
 *   - 设置项 diarizeAutoSpeakers 默认开启、可关闭
 */
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const imp = (file) => import(pathToFileURL(path.join(repo, 'src', 'lib', file)).href)
const quality = await imp('speaker-quality.js')
const settings = await imp('settings.js')

let failures = 0
function check(label, condition, detail) {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : '  ← ' + detail}`)
  if (!condition) failures += 1
}

/** 构造一个方向向量（维度 8），noise 控制相似度。 */
function vector(base, noise = 0) {
  return base.map((value) => value + noise)
}

/* 1. 相似度与平均 */
{
  check('同向相似度为 1', quality.cosineSimilarity([1, 0, 0], [1, 0, 0]) === 1)
  check('正交相似度为 0', quality.cosineSimilarity([1, 0], [0, 1]) === 0)
  check('维度不同返回 0', quality.cosineSimilarity([1, 0], [1, 0, 0]) === 0)
  check('空向量返回 0', quality.cosineSimilarity([], []) === 0)
  const average = quality.averageVectors([[1, 2], [3, 4]])
  check('向量平均正确', average[0] === 2 && average[1] === 3, JSON.stringify(average))
  check('没有有效向量返回 null', quality.averageVectors([]) === null)
}

/* 2. 好分离 vs 被拆碎 */
{
  const speakers = {
    S1: [1, 0, 0, 0, 0, 0, 0, 0],
    S2: [0, 1, 0, 0, 0, 0, 0, 0],
    S3: [0, 0, 1, 0, 0, 0, 0, 0],
    S4: [0, 0, 0, 1, 0, 0, 0, 0],
  }
  const goodTurns = []
  for (const [speaker, base] of Object.entries(speakers)) {
    for (const noise of [0, 0.05, -0.05]) {
      goodTurns.push({ speaker, start: goodTurns.length * 10, end: goodTurns.length * 10 + 8, embedding: vector(base, noise) })
    }
  }
  const good = quality.scoreTurns(goodTurns)
  check('好分离：4 人', good.speakers === 4, String(good.speakers))
  check('好分离：同人一致性高', good.intra > 0.9, String(good.intra))
  check('好分离：异人区分好', good.inter < 0.2, String(good.inter))
  check('好分离：分数为正且较高', good.score > 0.4, String(good.score))

  // 同一个人被拆成 8 个编号（向量都很像）
  const brokenTurns = []
  for (let index = 0; index < 8; index += 1) {
    brokenTurns.push({
      speaker: 'S' + String(index + 1),
      start: index * 10,
      end: index * 10 + 8,
      embedding: vector([1, 0, 0, 0, 0, 0, 0, 0], index * 0.01),
    })
  }
  const broken = quality.scoreTurns(brokenTurns)
  check('拆碎：人数多', broken.speakers === 8, String(broken.speakers))
  check('拆碎：异人相似度也高（说明是同一人被拆）', broken.inter > 0.8, String(broken.inter))
  check('拆碎：分数明显低于好分离', broken.score < good.score - 0.2, broken.score + ' vs ' + good.score)
}

/* 3. 短碎片与人数惩罚 */
{
  const base = [1, 0, 0, 0]
  const longTurns = [
    { speaker: 'S1', start: 0, end: 30, embedding: base },
    { speaker: 'S2', start: 30, end: 60, embedding: [0, 1, 0, 0] },
  ]
  const shortTurns = [
    { speaker: 'S1', start: 0, end: 1, embedding: base },
    { speaker: 'S2', start: 1, end: 2, embedding: [0, 1, 0, 0] },
    { speaker: 'S1', start: 2, end: 3, embedding: base },
    { speaker: 'S2', start: 3, end: 4, embedding: [0, 1, 0, 0] },
  ]
  const long = quality.scoreTurns(longTurns)
  const short = quality.scoreTurns(shortTurns)
  check('短碎片会降低分数', short.score < long.score, short.score + ' vs ' + long.score)
  check('短碎片比例被算出', short.shortRatio > 0.9, String(short.shortRatio))
}

/* 4. 选最高分；平分选人数少的 */
{
  const best = quality.chooseBestCandidate([
    { numClusters: 0, quality: { score: 0.2, speakers: 8 } },
    { numClusters: 4, quality: { score: 0.5, speakers: 4 } },
    { numClusters: 3, quality: { score: 0.4, speakers: 3 } },
  ])
  check('选择分数最高的候选', best.numClusters === 4, JSON.stringify(best))
  const tie = quality.chooseBestCandidate([
    { numClusters: 4, quality: { score: 0.5, speakers: 4 } },
    { numClusters: 3, quality: { score: 0.5, speakers: 3 } },
  ])
  check('平分时选人数少的', tie.numClusters === 3, JSON.stringify(tie))
  check('空候选返回 null', quality.chooseBestCandidate([]) === null)
}

/* 5. 设置项：自动人数优选默认开启、可关闭 */
{
  check('默认开启自动人数优选', settings.normalizeSettings({}).diarizeAutoSpeakers === true)
  check('可以关闭', settings.normalizeSettings({ diarizeAutoSpeakers: false }).diarizeAutoSpeakers === false)
  check('非法值回退为开启', settings.normalizeSettings({ diarizeAutoSpeakers: 'no' }).diarizeAutoSpeakers === true)
}

console.log(failures === 0 ? '\nALL SPEAKER-QUALITY TESTS PASSED' : `\n${failures} SPEAKER-QUALITY TEST(S) FAILED`)
process.exit(failures === 0 ? 0 : 1)
