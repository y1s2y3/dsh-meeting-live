/**
 * 离线测试：按说话人合并「一段发言」（对齐听悟的段落排版）。
 *
 * 背景：本地 646 段碎片化，听悟 154 段（平均 100 字/段）。
 * 这里验证 mergeSegmentsBySpeaker / buildTranscriptFromSegments 的合并规则。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const server = await import(pathToFileURL(path.join(repo, 'src', 'lib', 'server.js')).href)
const { mergeSegmentsBySpeaker, buildTranscriptFromSegments } = server

let failures = 0
function check(label, condition, detail) {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : '  ← ' + detail}`)
  if (!condition) failures += 1
}

/* 1. 连续同一说话人合并成一段 */
{
  const merged = mergeSegmentsBySpeaker([
    { speaker: 'S1', text: '先看一下最终要实现的东西。', at: 15 },
    { speaker: 'S1', text: '这个项目本来要做四个大屏。', at: 18 },
    { speaker: 'S2', text: '对。', at: 30 },
    { speaker: 'S1', text: '后来其中一个做成电子沙盘。', at: 33 },
  ])
  check('合并后 3 段', merged.length === 3, String(merged.length))
  check('同一人两段文字合并', merged[0].speaker === 'S1' && merged[0].text.includes('四个大屏'), merged[0]?.text)
  check('换人时开新段', merged[1].speaker === 'S2' && merged[2].speaker === 'S1')
  check('合并保留首段时间', merged[0].at === 15)
}

/* 2. 没标点时补句号；已有标点不重复 */
{
  const merged = mergeSegmentsBySpeaker([
    { speaker: 'S1', text: '第一句', at: 0 },
    { speaker: 'S1', text: '第二句', at: 5 },
    { speaker: 'S2', text: '第三句。', at: 10 },
    { speaker: 'S2', text: '第四句', at: 12 },
  ])
  check('无标点结尾补句号', merged[0].text === '第一句。第二句', merged[0]?.text)
  check('已有句号不重复加', merged[1].text === '第三句。第四句', merged[1]?.text)
}

/* 3. 间隔过大开新段；空文本跳过 */
{
  const merged = mergeSegmentsBySpeaker([
    { speaker: 'S1', text: '上半场。', at: 0 },
    { speaker: 'S1', text: '下半场。', at: 900 },
    { speaker: 'S1', text: '', at: 901 },
  ])
  check('间隔超过 5 分钟开新段', merged.length === 2, String(merged.length))
  check('空文本被跳过', merged.every((item) => item.text !== ''))
}

/* 4. buildTranscriptFromSegments：默认逐段一行；开启合并后按发言分段 */
{
  const segments = [
    { speaker: 'S1', text: '第一句。', at: 0 },
    { speaker: 'S1', text: '第二句。', at: 4 },
    { speaker: 'S2', text: '插一句。', at: 8 },
  ]
  const plain = buildTranscriptFromSegments(segments)
  check('默认逐段一行（保持旧行为）', plain.split('\n').length === 3, JSON.stringify(plain))
  const merged = buildTranscriptFromSegments(segments, { mergeSpeakerTurns: true })
  check('开启合并后两段', merged.split('\n').length === 2, JSON.stringify(merged))
  check('合并后第一段包含两句', merged.startsWith('S1：第一句。第二句。'), merged)
}

/* 5. 接线：relabel 后重建 transcript 时开启合并 */
{
  const source = fs.readFileSync(path.join(repo, 'src', 'lib', 'server.js'), 'utf8')
  check('relabel 后用说话人回合合并', source.includes('buildTranscriptFromSegments(relabeled, { mergeSpeakerTurns: true })'))
}

console.log(failures === 0 ? '\nALL SPEAKER-TURN TESTS PASSED' : `\n${failures} SPEAKER-TURN TEST(S) FAILED`)
process.exit(failures === 0 ? 0 : 1)
