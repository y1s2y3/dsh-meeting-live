/**
 * 离线测试：后台任务的「提示」与「列表状态」（底部悬浮状态条已移除）。
 *
 * 覆盖：
 *   ① 源码级：不再有悬浮状态条（无 dsm-taskbar / BackgroundTaskBar），进度只在会议列表徽标与完成提示里；
 *   ② 会议列表徽标：导入 / 重新转写 / 区分说话人 / 整理稿四种状态文案都在；
 *   ③ 任务完成后弹一次提示（转写 / 失败 / 说话人 / 整理稿 / 一键重新转写），27 秒轮询不重复弹；
 *   ④ 手动触发的说话人分离不弹提示；很久以前完成的任务不补弹。
 *
 * 用法：node tests/smoke-import-background.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const clientFile = path.join(root, 'src', 'lib', 'client.js');
let code = fs.readFileSync(clientFile, 'utf8');
const clientSource = code;

const hookStates = [];
let hookCursor = 0;
const React = {
  Component: class Component { constructor(props) { this.props = props; this.state = {}; } setState() { } },
  createElement(type, props, ...children) {
    const flat = children.length === 0 ? undefined : (children.length === 1 ? children[0] : children);
    return { type, props: { ...(props ?? {}), children: flat }, isElement: true };
  },
  useState(init) {
    const index = hookCursor++;
    if (!(index in hookStates)) hookStates[index] = typeof init === 'function' ? init() : init;
    return [hookStates[index], (value) => { hookStates[index] = typeof value === 'function' ? value(hookStates[index]) : value; }];
  },
  useEffect(fn) { try { const cleanup = fn(); return typeof cleanup === 'function' ? cleanup : undefined; } catch { return undefined; } },
  useRef(init) { return { current: init }; },
  useCallback(fn) { return fn; },
  useMemo(fn) { return fn(); },
  Fragment: 'Fragment',
};

globalThis.React = React;
globalThis.window = {
  __ModuleLoader__: { load: (opts) => { globalThis.__captured = opts; } },
  setInterval: () => 0,
  clearInterval: () => { },
  setTimeout: () => 0,
  clearTimeout: () => { },
  addEventListener() { },
  removeEventListener() { },
  location: { origin: 'http://localhost', pathname: '/' },
};
globalThis.document = {
  addEventListener() { }, removeEventListener() { },
  createElement: () => ({ style: {}, click() { }, remove() { }, setAttribute() { } }),
  body: { appendChild() { }, removeChild() { } }, head: { appendChild() { } },
  querySelector: () => null, querySelectorAll: () => [], getElementById: () => null,
  documentElement: { style: {}, setAttribute() { } },
  visibilityState: 'visible',
};
try {
  Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: 'node', clipboard: { writeText: async () => { } }, mediaDevices: { getUserMedia: async () => { throw new Error('no mic') }, enumerateDevices: async () => [] } },
    configurable: true,
    writable: true,
  });
} catch { }
globalThis.localStorage = { getItem: () => null, setItem() { }, removeItem() { }, key: () => null, length: 0 };
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, state: { meetings: [] }, meetings: [] }), text: async () => '' });
globalThis.location = globalThis.window.location;

const hookAnchor = '    exports.apply = apply';
if (!code.includes(hookAnchor)) { console.log('MISS hook anchor'); process.exit(1); }
code = code.replace(hookAnchor, `    globalThis.__TEST_HOOKS__ = { detectFinishedBackgroundTasks, getSnapshot: () => snapshot }\n${hookAnchor}`);

const requireStub = (name) => { if (name === 'react') return React; throw new Error('unexpected require: ' + name); };
(0, eval)(code);
globalThis.__captured.factory(requireStub);
const hooks = globalThis.__TEST_HOOKS__;
const getSnapshot = hooks.getSnapshot;

let failures = 0;
function check(label, condition, detail) {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : '  ← ' + detail}`);
  if (!condition) failures += 1;
}

// ① 悬浮状态条已彻底移除
check('源码：不再有悬浮状态条（无 dsm-taskbar / BackgroundTaskBar）',
  !clientSource.includes('dsm-taskbar') && !clientSource.includes('BackgroundTaskBar'),
  '');
check('源码：不再有拖动位置记忆/关闭状态条逻辑',
  !clientSource.includes('dsh-meeting-minutes:taskbar-pos') && !clientSource.includes('clampTaskbarPosition')
    && !clientSource.includes('关闭进度条'),
  '');

// ② 进度只保留在会议列表徽标（文案在源码里）
check('列表徽标：导入转写中', clientSource.includes('转写中 '), '');
check('列表徽标：重新转写中', clientSource.includes("'重新转写中…'"), '');
check('列表徽标：区分说话人', clientSource.includes("'区分说话人…'"), '');
check('列表徽标：整理中', clientSource.includes("'整理中…'"), '');

// ③ 完成提示：只弹一次，且只提示刚完成的
const finishedImport = {
  id: 'mt_2',
  title: '周例会',
  importing: {
    status: 'done', stage: 'done', done: 130, total: 130, chars: 5200, seconds: 3889,
    startedAt: Date.now() - 60000, finishedAt: Date.now(),
  },
};
getSnapshot().toasts = [];
hooks.detectFinishedBackgroundTasks([finishedImport]);
check('导入完成后弹一次成功提示', getSnapshot().toasts.length === 1
  && getSnapshot().toasts[0].level === 'success'
  && getSnapshot().toasts[0].title.includes('音频转写完成')
  && getSnapshot().toasts[0].body.includes('5,200 字'), JSON.stringify(getSnapshot().toasts));
hooks.detectFinishedBackgroundTasks([finishedImport]);
check('27 秒轮询重复读同一任务不会重复弹', getSnapshot().toasts.length === 1, String(getSnapshot().toasts.length));

// ④ 失败提示
getSnapshot().toasts = [];
hooks.detectFinishedBackgroundTasks([{
  id: 'mt_3',
  title: '客户会',
  importing: { status: 'failed', stage: 'failed', chars: 0, startedAt: Date.now() - 5000, finishedAt: Date.now(), error: '音频解码失败' },
}]);
check('导入失败后弹错误提示并带原因', getSnapshot().toasts.length === 1
  && getSnapshot().toasts[0].level === 'error'
  && getSnapshot().toasts[0].body.includes('音频解码失败'), JSON.stringify(getSnapshot().toasts));

// ⑤ 自动区分说话人完成提示；手动触发的分离不弹
getSnapshot().toasts = [];
hooks.detectFinishedBackgroundTasks([{
  id: 'mt_4',
  title: '评审会',
  diarizing: { status: 'done', mode: 'relabel', reason: 'import', speakers: 3, startedAt: Date.now() - 8000, finishedAt: Date.now() },
}]);
check('说话人区分完成弹成功提示', getSnapshot().toasts.length === 1
  && getSnapshot().toasts[0].title.includes('已按发音区分说话人')
  && getSnapshot().toasts[0].body.includes('3 位说话人'), JSON.stringify(getSnapshot().toasts));
getSnapshot().toasts = [];
hooks.detectFinishedBackgroundTasks([{
  id: 'mt_5',
  title: '手动分离',
  diarizing: { status: 'done', mode: 'relabel', reason: 'manual', speakers: 2, startedAt: Date.now() - 8000, finishedAt: Date.now() },
}]);
check('手动触发的说话人分离不弹提示（详情页已有进度卡片）', getSnapshot().toasts.length === 0, JSON.stringify(getSnapshot().toasts));

// ⑥ 整理稿 / 一键重新转写完成提示
getSnapshot().toasts = [];
hooks.detectFinishedBackgroundTasks([{
  id: 'mt_7',
  title: '整理稿会议',
  polishing: { status: 'done', startedAt: Date.now() - 3000, finishedAt: Date.now() },
}]);
check('整理稿完成弹提示', getSnapshot().toasts.length === 1 && getSnapshot().toasts[0].title.includes('整理稿已生成'),
  JSON.stringify(getSnapshot().toasts));
getSnapshot().toasts = [];
hooks.detectFinishedBackgroundTasks([{
  id: 'mt_8',
  title: '一键会议',
  enhancing: { status: 'done', reason: 'manual', startedAt: Date.now() - 5000, finishedAt: Date.now() },
}]);
check('一键重新转写完成弹提示', getSnapshot().toasts.length === 1 && getSnapshot().toasts[0].title.includes('重新转写完成'),
  JSON.stringify(getSnapshot().toasts));

// ⑦ 很久以前完成的任务不再补弹（页面关了很久再打开）
getSnapshot().toasts = [];
hooks.detectFinishedBackgroundTasks([{
  id: 'mt_6',
  title: '旧会议',
  importing: { status: 'done', chars: 100, startedAt: Date.now() - 3600000, finishedAt: Date.now() - 3600000 },
}]);
check('过期任务不补弹旧提示', getSnapshot().toasts.length === 0, JSON.stringify(getSnapshot().toasts));

console.log(failures === 0 ? '\nALL IMPORT BACKGROUND CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
