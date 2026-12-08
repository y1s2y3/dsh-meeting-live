/**
 * 离线测试：两步分治的第二步（规则替换术语）
 *   - isHanziSubsequence：只补标点/删重复 = 通过；替换汉字/新增词 = 不通过
 *   - applyTermReplacements：同音 + 长度≥3 + 右侧在术语表才替换
 *   - 2 字候选、非同音、非术语右侧一律不替换（防止把人名误改成机构名）
 *   - correctTranscript 集成：模型改字 → 回退原文；补标点 → 通过；术语规则替换生效
 */
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const imp = (file) => import(pathToFileURL(path.join(repo, 'src', 'lib', file)).href)
const replace = await imp('term-replace.js')
const summarize = await imp('summarize.js')

let failures = 0
function check(label, condition, detail) {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : '  ← ' + detail}`)
  if (!condition) failures += 1
}

/* 1. 汉字子序列校验 */
{
  check('只补标点通过', replace.isHanziSubsequence('巡捡人今天测试转写内容', '巡捡人，今天测试转写内容。') === true)
  check('删重复字通过', replace.isHanziSubsequence('你你你今天来', '你今天来') === true)
  check('删语气词通过', replace.isHanziSubsequence('嗯今天开会', '今天开会') === true)
  check('替换同音字不通过', replace.isHanziSubsequence('巡捡人', '巡检人') === false)
  check('新增词不通过', replace.isHanziSubsequence('后来做成大屏', '后来最终已经做成大屏') === false)
}

/* 2. 术语规则替换 */
{
  const candidates = [{ wrong: '安置部', right: '安质部', score: 1, count: 2 }]
  const result = replace.applyTermReplacements('我去了安置部开会，安置部通知', candidates, ['安质部'])
  check('同音长词被替换', result.text === '我去了安质部开会，安质部通知', result.text)
  check('替换次数被记录', result.applied.length === 1 && result.applied[0].count === 2, JSON.stringify(result.applied))

  const twoChars = replace.applyTermReplacements('安例来了', [{ wrong: '安例', right: '安莉', score: 1, count: 1 }], ['安莉'])
  check('2 字候选默认不替换（防人名误伤）', twoChars.text === '安例来了' && twoChars.applied.length === 0, twoChars.text)

  const nearNotSame = replace.applyTermReplacements('安全部开会', [{ wrong: '安全部', right: '安质部', score: 0.9, count: 1 }], ['安质部'])
  check('非同音候选不替换', nearNotSame.text === '安全部开会', nearNotSame.text)

  const notTerm = replace.applyTermReplacements('安置部开会', [{ wrong: '安置部', right: '安全部', score: 1, count: 1 }], ['安质部'])
  check('右侧不是术语表里的词不替换', notTerm.text === '安置部开会', notTerm.text)

  const alreadyCorrect = replace.applyTermReplacements('安质部开会', [{ wrong: '安质部', right: '安质部', score: 1, count: 1 }], ['安质部'])
  check('已经是正确写法不替换', alreadyCorrect.text === '安质部开会')
}

/* 3. correctTranscript 集成（mock fetch，不联网） */
{
  const requests = []
  const originalFetch = globalThis.fetch
  let reply = ''
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) })
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: reply } }] }),
    }
  }
  try {
    const { createSummarizer } = summarize
    const summarizer = createSummarizer({ ctx: { get: () => undefined }, logger: { warn: () => {}, info: () => {} } })
    const meeting = {
      id: 'mt_stage2',
      title: '测试会议',
      date: '2026-11-18',
      attendees: [],
      notes: '',
      transcript: '巡捡人：今天测试安置部内容。',
      transcriptSegments: [],
      speakerNames: {},
      summary: null,
    }
    const custom = { baseUrl: 'http://127.0.0.1:9', model: 'test', apiKey: '', temperature: 0.3, maxTokens: 8192 }
    const terms = ['安质部']

    reply = '巡捡人：今天测试安置部内容。'
    const punctuated = await summarizer.correctTranscript(meeting, { custom, terms, style: 'light' })
    check('只补标点保留原文，并规则替换术语', punctuated.includes('安质部') && punctuated.includes('巡捡人'), punctuated)

    reply = '巡检人：今天测试安质部内容。'
    const changed = await summarizer.correctTranscript(meeting, { custom, terms, style: 'light' })
    check('模型改字时回退原文（再规则替换术语）', changed.includes('巡捡人') && changed.includes('安质部'), changed)

    const system = String(requests[0]?.body?.messages?.[0]?.content ?? '')
    check('提示词要求只补标点、不改汉字', system.includes('标点员') && system.includes('禁止：修改任何汉字'), system.slice(0, 120))
    check('提示词不再注入术语表（避免诱导改字）', !system.includes('优先使用这些术语的正确写法'))
  } finally {
    globalThis.fetch = originalFetch
  }
}

console.log(failures === 0 ? '\nALL TERM-REPLACE TESTS PASSED' : `\n${failures} TERM-REPLACE TEST(S) FAILED`)
process.exit(failures === 0 ? 0 : 1)
