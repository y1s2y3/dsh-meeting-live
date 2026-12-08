#!/usr/bin/env node
/**
 * 一键更新：把 src/ 部署进 DSH 插件安装目录，并把 docs/ 里的业务术语与纠错经验
 * 导入本机设置。与 deploy.mjs 的区别：
 *   - 逐文件复制、失败自动重试 3 次，**不会因为一个文件失败就整批中止**；
 *   - 失败文件会列出来并写进 tools/last-update.log，方便定位；
 *   - 全部成功后才做设置导入（导入前自动备份 meeting-minutes.json）。
 *
 * 必须在 DSH Desktop 完全退出后运行（由 apply-update.cmd 调用）。
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = dirname(HERE)
const SRC = join(REPO, 'src')
const DSH_HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const TARGET = join(DSH_HOME, 'profiles', 'desktop', 'node_modules', 'dsh-meeting-live')
const STORE = join(DSH_HOME, 'storages', 'meeting-minutes.json')
const LOG = join(HERE, 'last-update.log')
const BACKUP_ROOT = join(REPO, 'backups')

const logLines = []
function log(message) {
  logLines.push(String(message))
  console.log(String(message))
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function desktopRunning() {
  try {
    const output = execFileSync('tasklist', [], { encoding: 'utf8', windowsHide: true })
    return /DSH Desktop/i.test(output)
  } catch {
    return false
  }
}

function copyTree(source, target, result) {
  mkdirSync(target, { recursive: true })
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name)
    const to = join(target, entry.name)
    if (entry.isDirectory()) {
      copyTree(from, to, result)
      continue
    }
    let ok = false
    let lastError = null
    for (let attempt = 0; attempt < 3 && !ok; attempt += 1) {
      try {
        if (existsSync(to)) {
          try { chmodSync(to, 0o666) } catch { /* 受保护时让 copyFileSync 报真实错误 */ }
        }
        copyFileSync(from, to)
        ok = true
      } catch (error) {
        lastError = error
        sleep(300)
      }
    }
    if (ok) result.copied += 1
    else {
      result.failed.push({ file: relative(REPO, from), error: String(lastError?.message ?? lastError) })
    }
  }
}

function backupInstall() {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const destination = join(BACKUP_ROOT, stamp + '-before-update')
  mkdirSync(destination, { recursive: true })
  if (existsSync(TARGET)) copyTree(TARGET, destination, { copied: 0, failed: [] })
  return destination
}

/** 术语/经验导入（与 tools/import-business-terms.mjs 保持同一规则）。 */
function importBusinessData() {
  const TERM_MAX_CHARS = 60
  const TERM_MAX_LINES = 200
  const NOTE_MAX_CHARS = 160
  const NOTE_MAX_LINES = 60
  const docs = join(REPO, 'docs')
  if (!existsSync(docs)) throw new Error('找不到 docs 目录：' + docs)
  const pick = (prefix) => readdirSync(docs)
    .filter((name) => name.startsWith(prefix) && name.endsWith('.txt'))
    .sort()
    .map((name) => join(docs, name))
  const readLines = (file) => readFileSync(file, 'utf8').split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
  const merge = (existing, additions, maxChars, maxLines) => {
    const seen = new Set()
    const merged = []
    for (const source of [existing, additions]) {
      for (const raw of source) {
        const line = String(raw ?? '').trim()
        if (line === '' || line.length > maxChars) continue
        const key = line.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        merged.push(line)
        if (merged.length >= maxLines) return merged
      }
    }
    return merged
  }
  if (!existsSync(STORE)) throw new Error('找不到插件数据：' + STORE)
  const termFiles = pick('术语表-')
  const noteFiles = pick('纠错经验-')
  const store = JSON.parse(readFileSync(STORE, 'utf8'))
  const settings = store.settings !== null && typeof store.settings === 'object' ? store.settings : {}
  const terms = merge(String(settings.terms ?? '').split(/\r?\n/), termFiles.flatMap(readLines), TERM_MAX_CHARS, TERM_MAX_LINES)
  const notes = merge(String(settings.correctionNotes ?? '').split(/\r?\n/), noteFiles.flatMap(readLines), NOTE_MAX_CHARS, NOTE_MAX_LINES)
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  copyFileSync(STORE, STORE + '.bak-' + stamp)
  store.settings = { ...settings, terms: terms.join('\n'), correctionNotes: notes.join('\n') }
  writeFileSync(STORE, JSON.stringify(store, null, 2), 'utf8')
  return { terms: terms.length, notes: notes.length }
}

function main() {
  log('==== DSH meeting-live update at ' + new Date().toISOString() + ' ====')
  if (!existsSync(join(SRC, 'package.json'))) throw new Error('找不到源码：' + SRC)
  // `--force`：由 update-now.cmd 用 PowerShell 确认过 Desktop 已关闭时，跳过这里的 tasklist 检测
  //（tasklist 在某些环境下会误报/漏报）。
  const force = process.argv.includes('--force')
  if (!force && desktopRunning()) {
    log('[STOP] DSH Desktop 还在运行：请完全退出 Desktop 后再运行。')
    writeFileSync(LOG, logLines.join('\n'), 'utf8')
    process.exit(1)
  }

  const backup = backupInstall()
  log('[OK] 已备份当前安装版 → ' + relative(REPO, backup))

  const result = { copied: 0, failed: [] }
  copyTree(SRC, TARGET, result)
  log('[COPY] 成功 ' + String(result.copied) + ' 个文件，失败 ' + String(result.failed.length) + ' 个')
  if (result.failed.length > 0) {
    for (const item of result.failed) log('  [FAIL] ' + item.file + ' ← ' + item.error)
    log('[STOP] 有文件没复制成功，已跳过设置导入。请再次完全退出 Desktop 后重试（可能仍有残留进程占用文件）。')
    writeFileSync(LOG, logLines.join('\n'), 'utf8')
    process.exit(1)
  }

  const imported = importBusinessData()
  log('[IMPORT] 术语 ' + String(imported.terms) + ' 条；纠错经验 ' + String(imported.notes) + ' 条')
  log('[DONE] 全部完成，可以重新打开 DSH Desktop。')
  writeFileSync(LOG, logLines.join('\n'), 'utf8')
}

try {
  main()
} catch (error) {
  log('[ERROR] ' + String(error?.message ?? error))
  writeFileSync(LOG, logLines.join('\n'), 'utf8')
  process.exit(1)
}
