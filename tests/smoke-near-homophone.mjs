/**
 * 离线测试：业务术语的同音/近音匹配（near-homophone）
 *   - 拼音表：常用字覆盖（安/质/置/巡/检/捡/查/察）
 *   - 拼音转换与相似度
 *   - 候选发现：安置部 → 安质部、巡捡 → 巡检；正确写法、远音词不误报
 *   - 英文术语不参与；候选数量上限；大文本性能
 *   - 纠错提示词注入疑似候选（mock fetch，不联网）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const imp = (file) => import(pathToFileURL(path.join(repo, 'src', 'lib', file)).href);
const near = await imp('near-homophone.js');
const { PINYIN_SYLLABLES } = await imp('pinyin-table.js');
const summarize = await imp('summarize.js');

let failures = 0;
function check(label, condition, detail) {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : '  ← ' + detail}`);
  if (!condition) failures += 1;
}

/* 1. 拼音表覆盖常用字 */
{
  check('拼音表有音节数量', Object.keys(PINYIN_SYLLABLES).length > 350, String(Object.keys(PINYIN_SYLLABLES).length));
  check('安读 an', (PINYIN_SYLLABLES.an ?? '').includes('安'));
  check('质/置/治读 zhi', (PINYIN_SYLLABLES.zhi ?? '').includes('质') && (PINYIN_SYLLABLES.zhi ?? '').includes('置'));
  check('部读 bu', (PINYIN_SYLLABLES.bu ?? '').includes('部'));
  check('巡读 xun', (PINYIN_SYLLABLES.xun ?? '').includes('巡'));
  check('检/捡读 jian', (PINYIN_SYLLABLES.jian ?? '').includes('检') && (PINYIN_SYLLABLES.jian ?? '').includes('捡'));
  check('查/察读 cha', (PINYIN_SYLLABLES.cha ?? '').includes('查') && (PINYIN_SYLLABLES.cha ?? '').includes('察'));
}

/* 2. 拼音转换 */
{
  const array = near.toPinyinArray('安质部');
  check('安质部 → an zhi bu', array.length === 3 && array[0][0] === 'an' && array[1][0] === 'zhi' && array[2][0] === 'bu', JSON.stringify(array));
  check('非汉字没有读音', near.syllablesOf('(').length === 0 && near.syllablesOf('a').length === 0);
  check('纯汉字判断', near.isAllHanzi('安质部') && !near.isAllHanzi('COC调度中心') && !near.isAllHanzi(''))
}

/* 3. 相似度 */
{
  check('同音为 1', near.syllableScore('an', 'an') === 1);
  check('平翘舌接近（zhi/zi）', near.syllableScore('zhi', 'zi') >= 0.7, String(near.syllableScore('zhi', 'zi')));
  check('前后鼻音接近（xin/xing）', near.syllableScore('xin', 'xing') >= 0.7, String(near.syllableScore('xin', 'xing')));
  check('远音分数低（quan/zhi）', near.syllableScore('quan', 'zhi') < 0.5, String(near.syllableScore('quan', 'zhi')));
  check('序列相似度（安置部/安质部）', near.sequenceScore(near.toPinyinArray('安置部').map((item) => item[0]), near.toPinyinArray('安质部').map((item) => item[0])) === 1);
}

/* 4. 候选发现 */
{
  const one = near.findHomophoneCandidates('我去了安置部开会', ['安质部']);
  check('发现 安置部 → 安质部', one.some((item) => item.wrong === '安置部' && item.right === '安质部' && item.score === 1), JSON.stringify(one));

  const correct = near.findHomophoneCandidates('安质部已经确认', ['安质部']);
  check('正确写法不产生候选', correct.length === 0, JSON.stringify(correct));

  const nearHit = near.findHomophoneCandidates('巡捡了一遍', ['巡检']);
  check('发现 巡捡 → 巡检（同音）', nearHit.some((item) => item.wrong === '巡捡' && item.right === '巡检'), JSON.stringify(nearHit));

  const notHit = near.findHomophoneCandidates('安全部已经确认', ['安质部']);
  check('远音词不误报（安全部 ≠ 安质部）', notHit.length === 0, JSON.stringify(notHit));

  const english = near.findHomophoneCandidates('COC调度忠心', ['COC调度中心']);
  check('英文缩写术语不参与近音匹配', english.length === 0, JSON.stringify(english));

  const multi = near.findHomophoneCandidates('安置部安置部安置部', ['安质部']);
  check('同一候选合并计数', multi.length === 1 && multi[0].count === 3, JSON.stringify(multi));

  const limit = near.findHomophoneCandidates('安置部 安全部 巡检 抽检 隐患 整改 复核 验收 项目部 指挥部', ['安质部', '巡检', '隐患', '抽检', '项目部', '指挥部'], { maxCandidates: 3 });
  check('候选数量受上限控制', limit.length <= 3, String(limit.length));
}

/* 5. 大文本性能（3 万字 + 100 个术语，应在 2 秒内） */
{
  const base = '我们现在先把巡检任务的下发流程和隐患整改的审批环节再确认一下然后继续讨论抽检比例和全面复查的安排细节';
  const text = base.repeat(800).slice(0, 30000);
  const terms = Array.from({ length: 100 }, (all, index) => '业务术语' + String(index % 10) + '号');
  const started = Date.now();
  const result = near.findHomophoneCandidates(text, terms);
  const elapsed = Date.now() - started;
  check('3 万字 + 100 术语在 2 秒内', elapsed < 2000, elapsed + 'ms');
  check('大文本返回数量有上限', result.length <= 20, String(result.length));
}

/* 6. 两步分治：近音候选用于规则替换，不再注入提示词（mock fetch，不联网） */
{
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: '安置部：测试转写。' } }] }),
    };
  };
  try {
    const { createSummarizer } = summarize;
    const summarizer = createSummarizer({ ctx: { get: () => undefined }, logger: { warn() {}, info() {} } });
    const meeting = {
      id: 'mt_near',
      title: '测试会议',
      date: '2026-11-18',
      attendees: [],
      notes: '',
      transcript: '安置部：测试转写。',
      transcriptSegments: [],
      speakerNames: {},
      summary: null,
    };
    const custom = { baseUrl: 'http://127.0.0.1:9', model: 'test', apiKey: '', temperature: 0.3, maxTokens: 8192 };
    const corrected = await summarizer.correctTranscript(meeting, { custom, terms: ['安质部'], notes: '', context: '' });
    check('近音候选被规则替换（安置部→安质部）', corrected.includes('安质部'), corrected);
    const system = String(requests[0]?.body?.messages?.[0]?.content ?? '');
    check('提示词不再注入候选（防止模型改字）', !system.includes('疑似同音/近音错写候选') && system.includes('标点员'), system.slice(0, 160));
  } finally {
    globalThis.fetch = originalFetch;
  }
}

/* 7. 宿主接线 */
{
  const summarizeSource = fs.readFileSync(path.join(repo, 'src', 'lib', 'summarize.js'), 'utf8');
  check('纠错对安全文本做近音匹配', summarizeSource.includes('findHomophoneCandidates(safeText, terms)'));
  check('候选用于规则替换', summarizeSource.includes('applyTermReplacements'));
}

console.log(failures === 0 ? '\nALL NEAR-HOMOPHONE TESTS PASSED' : `\n${failures} NEAR-HOMOPHONE TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
