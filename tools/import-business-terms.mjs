#!/usr/bin/env node
/**
 * 把仓库 docs/ 里的业务术语与纠错经验导入 DSH 插件本机设置。
 *
 * 为什么需要这个脚本：术语表和纠错经验属于**业务数据**，按约定不进插件发布包，
 * 只保存在本机的 meeting-minutes.json；手动在设置页粘贴容易漏项，这里做一次性导入。
 *
 * 重要：必须在 DSH Desktop **完全退出**后运行——Desktop 运行时插件以内存数据为准，
 * 直接改文件会被运行中的宿主覆盖。
 *
 * 用法（在插件源码仓库根目录）：
 *   node tools/import-business-terms.mjs
 *   node tools/import-business-terms.mjs --dry-run   # 只打印将要导入的内容
 *
 * 行为：读取 docs/术语表-*.txt 与 docs/纠错经验-*.txt，去重后合并进现有设置；
 * 写回前自动备份 meeting-minutes.json。
 */
import { copyFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = dirname(HERE)
const DSH_HOME = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const STORE = join(DSH_HOME, 'storages', 'meeting-minutes.json')
const DRY_RUN = process.argv.includes('--dry-run')

/** 术语：单条不超过 60 字、最多 200 条（与插件设置一致）。 */
const TERM_MAX_CHARS = 60
const TERM_MAX_LINES = 200
/** 纠错经验：单条不超过 160 字、最多 60 条。 */
const NOTE_MAX_CHARS = 160
const NOTE_MAX_LINES = 60

function listFiles(prefix) {
  const dir = join(REPO, 'docs')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((name) => name.startsWith(prefix) && name.endsWith('.txt'))
    .sort()
    .map((name) => join(dir, name))
}

function readLines(file) {
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
}

function mergeLines(existing, additions, maxChars, maxLines) {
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

function desktopLooksRunning() {
  try {
    const output = execFileSync('tasklist', [], { encoding: 'utf8', windowsHide: true })
    return /DSH Desktop\.exe/i.test(output) || /DSH Desktop/i.test(output)
  } catch {
    return false
  }
}

function main() {
  const termFiles = listFiles('术语表-')
  const noteFiles = listFiles('纠错经验-')
  const termAdditions = termFiles.flatMap(readLines)
  const noteAdditions = noteFiles.flatMap(readLines)
  console.log('术语文件：', termFiles.map((file) => file.replace(REPO + '\\', '')).join('、') || '（无）')
  console.log('经验文件：', noteFiles.map((file) => file.replace(REPO + '\\', '')).join('、') || '（无）')
  console.log('待导入：术语', termAdditions.length, '条；经验', noteAdditions.length, '条')

  if (!existsSync(STORE)) {
    console.error('[错误] 找不到插件数据：' + STORE + '（先运行过一次插件/录音后再试）')
    process.exit(1)
  }
  if (!DRY_RUN && desktopLooksRunning()) {
    console.error('[停止] DSH Desktop 正在运行。请先完全退出 Desktop，再运行本脚本；否则设置会被运行中的宿主覆盖。')
    process.exit(1)
  }

  const store = JSON.parse(readFileSync(STORE, 'utf8'))
  const settings = store.settings !== null && typeof store.settings === 'object' ? store.settings : {}
  const terms = mergeLines(
    String(settings.terms ?? '').split(/\r?\n/),
    termAdditions,
    TERM_MAX_CHARS,
    TERM_MAX_LINES,
  )
  const notes = mergeLines(
    String(settings.correctionNotes ?? '').split(/\r?\n/),
    noteAdditions,
    NOTE_MAX_CHARS,
    NOTE_MAX_LINES,
  )

  console.log('合并后：术语', terms.length, '条；经验', notes.length, '条')
  if (DRY_RUN) {
    console.log('\n--- 术语 ---\n' + terms.join('\n'))
    console.log('\n--- 纠错经验 ---\n' + notes.join('\n'))
    console.log('\n[dry-run] 没有写入任何文件。')
    return
  }

  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  const backup = STORE + '.bak-' + stamp
  copyFileSync(STORE, backup)
  store.settings = { ...settings, terms: terms.join('\n'), correctionNotes: notes.join('\n') }
  writeFileSync(STORE, JSON.stringify(store, null, 2), 'utf8')
  console.log('[完成] 已写入：' + STORE)
  console.log('[备份] ' + backup)
  console.log('下一步：重新启动 DSH Desktop，在设置 → 转写纠错与术语里确认内容。')
}

main()
