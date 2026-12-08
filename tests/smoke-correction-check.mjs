/**
 * 离线测试：纠错结果校验（防止模型加词）
 *   - lineSimilarity：原文行与纠错行的相似度
 *   - addedFragments：发现「原文没有的连续汉字 ≥2」新增
 *   - 正常纠错（单字替换）不误报；标点变化不误报
 *   - detectAddedWords：多行对齐 + 人名被换成机构名会被抓出（交给回退/审阅）
 *   - correctTranscript 集成：检测到加词时回退原文
 */
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const imp = (file) => import(pathToFileURL(path.join(repo, 'src', 'lib', file)).href)
const check = await imp('correction-check.js')
const summarize = await imp('summarize.js')

let failures = 0
function assert(label, condition, detail) {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : '  ← ' + detail}`)
  if (!condition) failures += 1
}

/* 1. 行相似度 */
{
  assert('相同行相似度 1', check.lineSimilarity('今天开会讨论大屏', '今天开会讨论大屏') === 1)
  assert('无关行相似度低', check.lineSimilarity('今天开会', '完全无关内容') < 0.2)
  assert('高相似行可对齐', check.lineSimilarity('后来做成四个大屏', '后来做成四个大屏了') > 0.8)
}

/* 2. 新增片段检测 */
{
  const added = check.addedFragments('后来做成那种现场电子沙盘了那就到三个', '后来最终已经做成那种现场电子沙盘了那就到三个')
  assert('抓到新增的「最终已经」', added.includes('最终已经'), JSON.stringify(added))

  const correctedWord = check.addedFragments('质量验品报审样板材料', '质量验评报审样板材料')
  assert('单字纠错（验品→验评）不算加词', correctedWord.length === 0, JSON.stringify(correctedWord))

  const punctuation = check.addedFragments('先看一下最终要实现的东西', '先看一下，最终要实现的东西。')
  assert('只补标点不算加词', punctuation.length === 0, JSON.stringify(punctuation))

  const mistaken = check.addedFragments('之前安例不是做了一版', '之前安质部不是做了一版')
  assert('人名被换成机构名会被抓出', mistaken.includes('质部'), JSON.stringify(mistaken))
}

/* 3. 多行对齐 */
{
  const original = '第一段：今天讨论大屏。\n第二段：后来做成电子沙盘。'
  const corrected = '第一段：今天讨论大屏。\n第二段：后来最终已经做成电子沙盘。'
  const added = check.detectAddedWords(original, corrected)
  assert('多行时也能定位加词', added.includes('最终已经'), JSON.stringify(added))
  const same = check.detectAddedWords(original, original)
  assert('没改动时无加词', same.length === 0)
}

/* 4. 两步分治后，correctTranscript 不再调用 detectAddedWords；
 *    这里只保留上面的纯函数测试，纠错链路见 smoke-term-replace.mjs。 */

console.log(failures === 0 ? '\nALL CORRECTION-CHECK TESTS PASSED' : `\n${failures} CORRECTION-CHECK TEST(S) FAILED`)
process.exit(failures === 0 ? 0 : 1)
