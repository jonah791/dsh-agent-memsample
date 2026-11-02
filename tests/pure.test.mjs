/**
 * memsample 纯函数层测试（`node --test tests/pure.test.mjs`）。
 *
 * 这里钉的是**判据**，不是实现：
 *   - 首行不判 surge（没有可比对象就不下判断）
 *   - 只有**涨**才标 surge（跌 500 MB 不是事态）
 *   - 坏行不许把整份历史读不出来（进程被杀时会留半截行）
 *   - 单点/零样本时 growthPerHour 必须是 null（不编一个 0 出来）
 *   - 留存裁剪只碰自己认识的文件名
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MAX_CONSECUTIVE_FAILURES,
  dayFromFileName,
  dayKey,
  fileNameFor,
  humanBytes,
  renderView,
  localIso,
  makeLine,
  parseLines,
  serializeLine,
  shouldStop,
  staleFiles,
  summarize,
} from '../lib/pure.js'

const MB = 1024 * 1024
const GB = 1024 * MB

/** 造一份假 usage。默认 1 GB 堆。 */
const usage = (heapUsed, rss = heapUsed + 600 * MB) => ({
  heapUsed, heapTotal: heapUsed + 64 * MB, external: 40 * MB, arrayBuffers: 2 * MB, rss,
})

test('首行 dHeap 为 null 且不判 surge —— 没有可比对象就不下判断', () => {
  const first = makeLine(1_800_000_000_000, 12, usage(3 * GB), null, 256 * MB)
  assert.equal(first.dHeap, null)
  assert.equal('surge' in first, false)
})

test('surge 只标「涨」：跌 500 MB 不是事态', () => {
  const prev = makeLine(1_800_000_000_000, 10, usage(3 * GB), null, 256 * MB)
  const up = makeLine(1_800_000_300_000, 310, usage(3.5 * GB), prev, 256 * MB)
  assert.equal(up.dHeap, 512 * MB)
  assert.equal(up.surge, true)
  const down = makeLine(1_800_000_600_000, 610, usage(3 * GB), up, 256 * MB)
  assert.equal(down.dHeap, -(512 * MB))
  assert.equal('surge' in down, false, '跌幅再大也不许标 surge')
})

test('surge 有阈值下界：差 1 字节都不标', () => {
  const prev = makeLine(1_800_000_000_000, 10, usage(1 * GB), null, 256 * MB)
  const justUnder = makeLine(1_800_000_300_000, 310, usage(1 * GB + 256 * MB - 1), prev, 256 * MB)
  assert.equal('surge' in justUnder, false)
  const exact = makeLine(1_800_000_600_000, 610, usage(1 * GB + 2 * 256 * MB - 1), justUnder, 256 * MB)
  assert.equal(exact.surge, true, '恰好等于阈值就该标（>= 不是 >）')
})

test('localIso 带本地偏移、可被 Date.parse 读回（不是 UTC 的 Z）', () => {
  const ms = 1_800_000_000_000
  const iso = localIso(ms)
  assert.match(iso, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/)
  assert.equal(iso.endsWith('Z'), false, '凌晨看日志不该要心算 8 小时')
  // 秒级往返：抹掉毫秒后应完全相等
  assert.equal(Date.parse(iso), Math.floor(ms / 1000) * 1000)
})

test('dayKey 按本地日切，与 fileNameFor / dayFromFileName 往返', () => {
  const day = dayKey(1_800_000_000_000)
  assert.match(day, /^\d{4}-\d{2}-\d{2}$/)
  const file = fileNameFor(day)
  assert.equal(dayFromFileName(file), day)
  assert.equal(dayFromFileName('notes.jsonl'), null, '别人的文件一律不认')
  assert.equal(dayFromFileName('mem-2026-1-1.jsonl'), null, '不符合补零格式也不认')
})

test('parseLines 容错：半截末行不许让整份历史读不出来', () => {
  const a = makeLine(1_800_000_000_000, 1, usage(1 * GB), null, 256 * MB)
  const text = serializeLine(a) + '{"ts":"2026-11-03T06:0'  // 进程死在写一半
  const r = parseLines(text)
  assert.equal(r.lines.length, 1, '完整那行必须还在')
  assert.equal(r.bad, 1, '坏行要被计数，不许静默丢')
  assert.equal(r.lines[0].heapUsed, 1 * GB)
})

test('parseLines 拒绝形状不对的行（只有 ts 没有读数不算采样）', () => {
  const r = parseLines('{"ts":"2026-11-03T06:00:00+08:00"}\n{"mark":"x"}\n')
  assert.equal(r.lines.length, 0)
  assert.equal(r.bad, 2)
})

test('summarize 零样本 / 单点都不编 growthPerHour', () => {
  const empty = summarize([])
  assert.equal(empty.count, 0)
  assert.equal(empty.growthPerHour, null)
  const one = makeLine(1_800_000_000_000, 1, usage(1 * GB), null, 256 * MB)
  const s = summarize([one])
  assert.equal(s.count, 1)
  assert.equal(s.growthPerHour, null, '一个点算不出速率，就该是 null')
  assert.equal(s.windowMin, 0)
})

test('summarize 两小时涨 1 GB ⇒ 净增 512 MB/小时，min/max/mean 与 surge 计数正确', () => {
  const t0 = 1_800_000_000_000
  const l0 = makeLine(t0, 0, usage(1 * GB), null, 256 * MB)
  const l1 = makeLine(t0 + 3600_000, 3600, usage(1.5 * GB), l0, 256 * MB)
  const l2 = makeLine(t0 + 7200_000, 7200, usage(2 * GB), l1, 256 * MB)
  const s = summarize([l0, l1, l2])
  assert.equal(s.count, 3)
  assert.equal(s.windowMin, 120)
  assert.equal(s.heapUsed.min, 1 * GB)
  assert.equal(s.heapUsed.max, 2 * GB)
  assert.equal(s.heapUsed.last, 2 * GB)
  assert.equal(s.growthPerHour, 512 * MB)
  // 每步 +512 MB ≥ 256 MB 阈值 ⇒ 两次 surge；首行不算
  assert.equal(s.surges, 2)
})

test('staleFiles 只删自己认识的文件名，且保留最近 N 天（含今天）', () => {
  const now = Date.parse('2026-11-03T12:00:00')
  const files = [
    'mem-2026-11-03.jsonl',
    'mem-2026-11-02.jsonl',
    'mem-2026-11-01.jsonl',
    'mem-2026-10-20.jsonl',
    'notes.jsonl',
    'README.md',
  ]
  const stale = staleFiles(files, 3, now)
  assert.deepEqual(stale.sort(), ['mem-2026-10-20.jsonl'], '只有超出 3 天窗口的那一个')
  // 别人的文件永远不在删除名单里（哪怕它很老）
  assert.equal(stale.includes('notes.jsonl'), false)
  assert.equal(stale.includes('README.md'), false)
})

test('retainDays=0 ⇒ 不裁剪任何文件（显式关闭不是「全删」）', () => {
  const now = Date.parse('2026-11-03T12:00:00')
  assert.deepEqual(staleFiles(['mem-2026-01-01.jsonl'], 0, now), [])
})

test('shouldStop 到阈值才停表（早一轮都不停）', () => {
  assert.equal(shouldStop(MAX_CONSECUTIVE_FAILURES - 1), false)
  assert.equal(shouldStop(MAX_CONSECUTIVE_FAILURES), true)
})

test('humanBytes 换算（报告里只许有一个换算式）', () => {
  assert.equal(humanBytes(512), '512 B')
  assert.equal(humanBytes(2048), '2 KB')
  assert.equal(humanBytes(3 * MB), '3.0 MB')
  assert.equal(humanBytes(-2 * GB), '-2.00 GB')
})

// ---------- 渲染层：这里钉的是「空」与「读不到」必须长得不一样 ----------

test('渲染：action=status/now 不带 summary，但**有 last** ⇒ 必须显示最近一次采样，不许说「无采样」', () => {
  // 这是 2026-11-03 第一次实跑的现场 bug：采样明明写成功了，工具报「（无采样）」，
  // 而它的样子与「插件真的没工作」一模一样 —— 差一点让我去查错误的层。
  const line = makeLine(1_800_000_000_000, 122, usage(1 * GB, 3 * GB), null, 256 * MB)
  const text = renderView({ enabled: true, intervalMs: 300000, file: 'x.jsonl', last: line })
  assert.match(text, /本进程最近一次采样/)
  assert.match(text, /1\.00 GB/)
  assert.doesNotMatch(text, /无采样记录/)
})

test('渲染：确实什么都没有时，才允许说「暂无采样记录」', () => {
  const text = renderView({ enabled: true, intervalMs: 300000, file: 'x.jsonl', last: {} })
  assert.match(text, /本进程暂无采样记录/)
})

test('渲染：有 summary 时给窗口读数与逐行明细，且 surge 行被标出来', () => {
  const t0 = 1_800_000_000_000
  const l0 = makeLine(t0, 0, usage(1 * GB), null, 256 * MB)
  const l1 = makeLine(t0 + 300_000, 300, usage(2 * GB), l0, 256 * MB)
  const text = renderView({ enabled: true, intervalMs: 300000, file: 'x.jsonl', lines: [l0, l1], summary: summarize([l0, l1]) })
  assert.match(text, /窗口 5 分钟 \/ 2 行/)
  assert.match(text, /SURGE/)
  assert.doesNotMatch(text, /无采样记录/)
})

test('渲染：停表与末次错误都要出现在正文里（不许只藏在返回值里）', () => {
  const text = renderView({ enabled: false, stopped: true, stopReason: '连续 5 轮失败，已停表', lastError: 'EACCES: 拒绝访问' })
  assert.match(text, /已停表：连续 5 轮失败/)
  assert.match(text, /末次错误：EACCES/)
})
