/**
 * 离线测试：纠错经验（correctionNotes）
 *   - 设置归一化：去 # 注释 / 空行 / 去重 / 单条限长 / 条数上限 / 总字数上限
 *   - effectiveCorrectionNotes：注入提示词时按顺序截断到 1200 字
 *   - correctTranscript：经验确实拼进 system 提示词（mock fetch，不联网）
 *   - 宿主：录音结束纠错时把经验传给 summarizer
 *   - 前端：设置页有「纠错经验」输入框与保存按钮
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const imp = (file) => import(pathToFileURL(path.join(repo, 'src', 'lib', file)).href);
const settings = await imp('settings.js');
const summarize = await imp('summarize.js');

let failures = 0;
function check(label, condition, detail) {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : '  ← ' + detail}`);
  if (!condition) failures += 1;
}

/* 1. 默认值 */
{
  const empty = settings.normalizeSettings({});
  check('默认纠错经验为空', empty.correctionNotes === '', JSON.stringify(empty.correctionNotes));
  check('DEFAULT_SETTINGS 含 correctionNotes', settings.DEFAULT_SETTINGS.correctionNotes === '');
  check('配置了单条/条数/总字数上限', settings.CORRECTION_NOTES_LINE_MAX_CHARS === 160
    && settings.CORRECTION_NOTES_MAX_LINES === 60
    && settings.CORRECTION_NOTES_MAX_CHARS === 4000
    && settings.CORRECTION_NOTES_IN_PROMPT_CHARS === 1200);
}

/* 2. 归一化：去注释、去空行、去首尾空格、去重、丢超长单条 */
{
  const overlong = '这是一条非常长的纠错经验，'.repeat(20);
  const raw = ['# 注释行会被忽略', '  隐患等级：质量用 ABC  ', '', '隐患等级：质量用 ABC', '第二行经验', overlong].join('\n');
  const normalized = settings.normalizeSettings({ correctionNotes: raw }).correctionNotes;
  check('去掉 # 注释行', !normalized.includes('注释行会被忽略'));
  check('去首尾空格并保留原顺序', normalized === '隐患等级：质量用 ABC\n第二行经验', JSON.stringify(normalized));
  check('重复条目只保留一条', normalized.split('\n').filter((line) => line === '隐患等级：质量用 ABC').length === 1);
  check('超长单条（>160 字）被丢弃', !normalized.includes('这是一条非常长的纠错经验'));
  const tooMany = Array.from({ length: 80 }, (all, index) => '经验' + String(index)).join('\n');
  check('条目最多 60 条', settings.normalizeSettings({ correctionNotes: tooMany }).correctionNotes.split('\n').length === 60);
  const tooLong = Array.from({ length: 60 }, (all, index) => '第' + String(index) + '条' + '字'.repeat(150)).join('\n');
  const clipped = settings.normalizeSettings({ correctionNotes: tooLong }).correctionNotes;
  check('总字数不超过 4000', clipped.length <= 4000 && clipped.length > 3000, String(clipped.length));
}

/* 2.5 通用校对规则：随插件发布，所有安装者生效，且不含业务词 */
{
  const { COMMON_CORRECTION_RULES, CORRECTION_RULES_VERSION } = await imp('correction-rules.js');
  check('通用规则有版本号', Number.isInteger(CORRECTION_RULES_VERSION) && CORRECTION_RULES_VERSION >= 2, String(CORRECTION_RULES_VERSION));
  check('通用规则覆盖重复收敛（你你你 → 你）', COMMON_CORRECTION_RULES.includes('连续重复 3 次') && COMMON_CORRECTION_RULES.includes('你你你'));
  check('通用规则要求保留说话人标记', COMMON_CORRECTION_RULES.includes('说话人标记'));
  check('通用规则要求只输出校对全文', COMMON_CORRECTION_RULES.includes('只输出校对后的全文'));
  check('通用规则纳入同音字与近音字', COMMON_CORRECTION_RULES.includes('同音字与近音字'));
  check('同音规则按搭配判断、不按读音直接替换', COMMON_CORRECTION_RULES.includes('不要按读音直接替换') && COMMON_CORRECTION_RULES.includes('结合上下文搭配判断'));
  check('同音规则覆盖平翘舌/前后鼻音等近音类型', COMMON_CORRECTION_RULES.includes('平翘舌') && COMMON_CORRECTION_RULES.includes('前后鼻音') && COMMON_CORRECTION_RULES.includes('n/l'));
  check('同音规则给出常见易混搭配（查/察、账/帐、在/再）', COMMON_CORRECTION_RULES.includes('查/察') && COMMON_CORRECTION_RULES.includes('账/帐') && COMMON_CORRECTION_RULES.includes('在/再'));
  check('同音规则要求拿不准就不改', COMMON_CORRECTION_RULES.includes('拿不准就不改') || COMMON_CORRECTION_RULES.includes('无法确定时保留原字'));
  check('通用规则不混入具体项目业务词', !/COC|安质部|巡检|隐患|抽检/.test(COMMON_CORRECTION_RULES));
}

/* 2.6 转写整理强度：v1.18.1 起固定「书面化」（删语气词），旧配置的 light 也按 polish 处理 */
{
  const empty = settings.normalizeSettings({});
  check('默认整理强度为 polish（删语气词/口头禅）', empty.transcriptStyle === 'polish', empty.transcriptStyle);
  check('旧的 light 配置也按 polish 处理', settings.normalizeSettings({ transcriptStyle: 'light' }).transcriptStyle === 'polish');
  check('非法整理强度仍回退 polish', settings.normalizeSettings({ transcriptStyle: 'crazy' }).transcriptStyle === 'polish');
}

/* 3. effectiveCorrectionNotes：注入上限 1200 字、按顺序取 */
{
  const many = Array.from({ length: 30 }, (all, index) => '第' + String(index) + '条经验' + '字'.repeat(100)).join('\n');
  const effective = settings.effectiveCorrectionNotes({ correctionNotes: many });
  check('注入文本不超过 1200 字', effective.length <= 1200 && effective.length > 1000, String(effective.length));
  check('按书写顺序取前面的条目', effective.startsWith('第0条经验'));
  check('空设置返回空字符串', settings.effectiveCorrectionNotes({}) === '' && settings.effectiveCorrectionNotes({ correctionNotes: '' }) === '');
}

/* 4. correctTranscript（两步分治）：LLM 只补标点，术语走规则替换（mock fetch，不联网） */
{
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ choices: [{ message: { content: '巡捡人：今天测试安置部内容。' } }] }),
    };
  };
  try {
    const { createSummarizer } = summarize;
    const summarizer = createSummarizer({
      ctx: { get: () => undefined },
      logger: { warn() {}, info() {} },
    });
    const meeting = {
      id: 'mt_mock2',
      title: '测试会议',
      date: '2026-11-18',
      attendees: [],
      notes: '',
      transcript: '巡捡人：今天测试安置部内容。',
      transcriptSegments: [],
      speakerNames: {},
      summary: null,
    };
    const custom = { baseUrl: 'http://127.0.0.1:9', model: 'test', apiKey: '', temperature: 0.3, maxTokens: 8192 };
    const corrected = await summarizer.correctTranscript(meeting, { custom, terms: ['安质部'], notes: '安质部（不是安置部）', context: '' });
    check('两步分治：标点保留 + 术语规则替换', corrected.includes('安质部') && corrected.includes('巡捡人'), corrected);
    const system = String(requests[0]?.body?.messages?.[0]?.content ?? '');
    check('提示词是「标点员」角色', system.includes('标点员') && system.includes('禁止：修改任何汉字'), system.slice(0, 100));
    check('提示词不再注入术语/经验（避免诱导改字）', !system.includes('优先使用这些术语') && !system.includes('领域知识与易错点'));
    check('轻度档只补标点/删重复', system.includes('只做两件事'));
    requests.length = 0;
    await summarizer.correctTranscript(meeting, { custom, terms: ['安质部'], style: 'polish' });
    const polishSystem = String(requests[0]?.body?.messages?.[0]?.content ?? '');
    check('书面化档允许删语气词', polishSystem.includes('只做三件事') && polishSystem.includes('语气词'));
  } finally {
    globalThis.fetch = originalFetch;
  }
}

/* 5. 宿主与前端接线 */
{
  const server = fs.readFileSync(path.join(repo, 'src', 'lib', 'server.js'), 'utf8');
  check('宿主纠错时传入纠错经验', server.includes('notes: effectiveCorrectionNotes(settingsNow)'));
  check('宿主引入 effectiveCorrectionNotes', server.includes('effectiveCorrectionNotes,'));
  const summarizeSource = fs.readFileSync(path.join(repo, 'src', 'lib', 'summarize.js'), 'utf8');
  check('纠错走两步分治（汉字子序列校验 + 规则替换）', summarizeSource.includes('isHanziSubsequence') && summarizeSource.includes('applyTermReplacements'));
  const client = fs.readFileSync(path.join(repo, 'src', 'lib', 'client.js'), 'utf8');
  check('设置页有纠错经验输入框', client.includes('纠错经验（一行一条') && client.includes('value: notesText'));
  check('设置页有保存纠错经验按钮', client.includes('保存纠错经验') && client.includes('saveCorrectionNotes'));
  check('设置页不再有转写整理强度选项（固定书面化）', !client.includes('转写整理强度'));
  check('宿主固定按书面化做纠错', fs.readFileSync(path.join(repo, 'src', 'lib', 'server.js'), 'utf8').includes("style: 'polish'"));
  check('输入时标记 touched，避免被刷新覆盖', client.includes('notesTouchedRef.current = true') && client.includes('notesTouchedRef.current !== true'));
  check('做本地输入状态与保存中状态', client.includes('setNotesText') && client.includes('notesSaving'));
}

console.log(failures === 0 ? '\nALL CORRECTION-NOTES TESTS PASSED' : `\n${failures} CORRECTION-NOTES TEST(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
