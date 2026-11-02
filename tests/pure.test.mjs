/**
 * memsample 纯函数层测试（`node --test tests/pure.test.mjs`）。
 *
 * 这里钉的是**判据**，不是实现：
 *   - 首行不判 surge（没有可比对象就不下判断）
 *   - 只有**涨**才标 surge（跌 500 MB 不是事态）
 *   - 坏行不许把整份历史读不出来（进程被杀时会留半截行）
 *   - 单点/零样本时 growthPerHour 必须是 null（不编一个 0 出来）
 *   - 留存裁剪只碰自己认识的文件名
 *   - **跨进程的两段不许接成一条曲线**（2026-11-03 上线首跑就踩：8 行报出「净增 3.45 GB/小时」）
 *   - 标记行是本工具自己写的合法行，不许算成「坏行」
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
  procStartMs,
  segmentLines,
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

test('渲染：action=mark 成功时必须说「写了什么」——不许说「暂无采样记录」（同族第三例）', () => {
  // 2026-11-03 首次真用 `mark`：标记写进文件了，渲染却回「（本进程暂无采样记录）」。
  // 「做了某件事，工具却说没做」在这一个文件里已经出现三次（status / now / mark），
  // 所以这条钉的是**类**而不是那一处：凡是成功动作，返回值必须说出做了什么。
  const text = renderView({ enabled: true, intervalMs: 300000, file: 'x.jsonl', ok: true, mark: '重启前：待生效两项', last: {} })
  assert.match(text, /已写入标记：重启前：待生效两项/)
  assert.doesNotMatch(text, /暂无采样记录/)
})

test('渲染：mark 失败时不许说「已写入」（失败要说失败）', () => {
  const text = renderView({ enabled: true, intervalMs: 300000, file: 'x.jsonl', ok: false, mark: 'x', lastError: 'EACCES: 拒绝访问' })
  assert.doesNotMatch(text, /已写入标记/)
  assert.match(text, /末次错误：EACCES/)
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

// ---------- 进程边界：这一节是上线当天那个假读数的回归测试 ----------

/**
 * 2026-11-03 首跑的真实 8 行（逐字取自 `mem_sample(action="tail")` 的实际输出，含 `t` 值）：
 *
 * ```
 * 06:42:52 t=2    heap 141.4 MB   ← 预检的组合试运行（挂载即采一行，随即退出）
 * 06:43:21 t=2    heap 141.7 MB   ← 真进程挂载
 * 06:45:21 t=122  heap 1009.6 MB  ← 开机峰
 * 06:48:21 t=302  heap 934.1 MB
 * 06:51:10 t=2    heap 141.3 MB   ← 又一次预检试运行
 * 06:51:38 t=2    heap 141.7 MB   ← 真进程挂载（06:51:36 重启）
 * 06:53:15 t=99   heap 1.18 GB    ← 第二个开机峰
 * 06:56:38 t=302  heap 951.6 MB
 * ```
 *
 * 旧代码把首尾一减 ⇒ 「14 分钟涨 810 MB」⇒ 「净增 3.45 GB/小时」。
 * 那个数在物理上不可能（末进程才活了 5 分钟），却长得跟趋势一模一样。
 *
 * ⚠ 这里刻意**不**给 `pid`（老行本来就没有），这就是考「回落判据漏检」的场：
 * `t=2` 接 `t=2` 不回落，但两次挂载的进程启动时刻差了 29 秒。
 */
const realEight = () => {
  const base = Date.parse('2026-11-03T06:42:52+08:00')
  const at = (sec) => base + sec * 1000
  return [
    makeLine(at(0), 2, usage(141.4 * MB, 300.9 * MB), null, 256 * MB),
    makeLine(at(29), 2, usage(141.7 * MB, 298.7 * MB), null, 256 * MB),
    makeLine(at(149), 122, usage(1009.6 * MB, 2930 * MB), null, 256 * MB),
    makeLine(at(329), 302, usage(934.1 * MB, 1100 * MB), null, 256 * MB),
    makeLine(at(498), 2, usage(141.3 * MB, 301.0 * MB), null, 256 * MB),
    makeLine(at(526), 2, usage(141.7 * MB, 298.4 * MB), null, 256 * MB),
    makeLine(at(623), 99, usage(1180.6 * MB, 3160 * MB), null, 256 * MB),
    makeLine(at(826), 302, usage(951.6 * MB, 2910 * MB), null, 256 * MB),
  ]
}

test('回归：靠「ts - t」反推的启动时刻切段 —— t 不回落也能认出换了进程', () => {
  const segs = segmentLines(realEight())
  assert.equal(segs.length, 4, '真实文件里是 4 个进程，不是 2 个（预检试运行也算一次挂载）')
  assert.deepEqual(segs.map((s) => s.length), [1, 3, 1, 3])

  const s = summarize(realEight())
  assert.equal(s.count, 3, '只统计当前进程那 3 行')
  assert.equal(s.segments, 4)
  assert.equal(s.excludedBefore, 5, '被排除的行必须报出来，不许静默丢弃')
  assert.equal(s.pid, null, '老行没有 pid ⇒ 报 null，不猜一个')
  assert.equal(s.heapUsed.last, 951.6 * MB)
})

test('回归：跨进程相减的「净增 3.45 GB/小时」不许再出现（窗口 <30 分钟 ⇒ 不给速率）', () => {
  const s = summarize(realEight())
  assert.equal(s.growthPerHour, null, '5 分钟窗口里不给每小时折算')
  const text = renderView({ enabled: true, intervalMs: 300000, file: 'x.jsonl', lines: realEight(), summary: s })
  assert.doesNotMatch(text, /3\.45 GB/, '那个数是拼接出来的，一个字都不许再出现')
  assert.match(text, /趋势样本不足/)
  assert.match(text, /窗口里有 4 个进程/)
  assert.match(text, /前面 5 行属其它进程、已排除/)
})

test('pid 变化单独也能切段（新行带 pid 之后的主判据）', () => {
  const base = Date.parse('2026-11-03T06:42:52+08:00')
  const lines = [
    makeLine(base, 302, usage(1 * GB), null, 256 * MB, 11111),
    makeLine(base + 29_000, 331, usage(1.1 * GB), null, 256 * MB, 22222),
  ]
  assert.equal(segmentLines(lines).length, 2)
  assert.equal(summarize(lines).pid, 22222)
})

test('同一个进程里 t 与启动时刻都自洽 ⇒ 只有一段（别把正常采样切碎）', () => {
  const base = Date.parse('2026-11-03T06:42:52+08:00')
  const lines = [0, 120, 300, 600].map((s) => makeLine(base + s * 1000, 2 + s, usage(1 * GB), null, 256 * MB, 7))
  assert.equal(segmentLines(lines).length, 1)
  assert.equal(summarize(lines).count, 4)
})

test('ts 读不回来时不做切分（信息缺失时保守：宁可不切，不凭空造边界）', () => {
  assert.equal(procStartMs({ ts: 'not-a-date', t: 5, heapUsed: 1 }), null)
  const a = makeLine(1_800_000_000_000, 10, usage(1 * GB), null, 256 * MB)
  const b = { ...a, ts: '再见了' }
  assert.equal(segmentLines([a, b]).length, 1)
})

test('峰后斜率：60 分钟回落 300 MB ⇒ -300 MB/小时（这才是「有没有缓慢泄漏」的答案）', () => {
  const t0 = Date.parse('2026-11-03T08:00:00+08:00')
  const peak = makeLine(t0 + 120_000, 120, usage(1200 * MB), null, 256 * MB, 9)
  const later = makeLine(t0 + 120_000 + 3600_000, 3720, usage(900 * MB), peak, 256 * MB, 9)
  const s = summarize([peak, later])
  assert.equal(s.peak.heapUsed, 1200 * MB)
  assert.equal(s.peak.t, 120)
  assert.equal(s.afterPeakPerHour, -300 * MB)
  const text = renderView({ enabled: true, intervalMs: 300000, file: 'x.jsonl', summary: s })
  assert.match(text, /在回落.*不是缓慢泄漏/)
})

test('峰后不足 30 分钟 ⇒ 斜率为 null，正文说「先不下判断」（不许拿 5 分钟当趋势）', () => {
  const t0 = Date.parse('2026-11-03T08:00:00+08:00')
  const peak = makeLine(t0, 0, usage(1200 * MB), null, 256 * MB, 9)
  const later = makeLine(t0 + 300_000, 300, usage(900 * MB), peak, 256 * MB, 9)
  const s = summarize([peak, later])
  assert.equal(s.afterPeakPerHour, null)
  assert.match(renderView({ enabled: true, intervalMs: 300000, file: 'x.jsonl', summary: s }), /先不下判断/)
})

// ---------- 标记行：它是我自己写的合法行 ----------

test('标记行进 marks、不算坏行；且与采样行排在同一条时间线上', () => {
  const r = parseLines(
    '{"ts":"2026-11-03T06:00:00+08:00","mark":"开始导出"}\n'
    + '{"ts":"2026-11-03T06:01:00+08:00","heapUsed":1073741824,"rss":2147483648,"t":60}\n'
    + '{"ts":"2026-11-03T06:02:00+08:00","mark":"导出结束"}\n',
  )
  assert.equal(r.lines.length, 1)
  assert.equal(r.marks.length, 2)
  assert.equal(r.bad, 0, '自己写的标记行不是坏行')

  const text = renderView({ enabled: true, intervalMs: 300000, file: 'x.jsonl', lines: r.lines, marks: r.marks, summary: summarize(r.lines) })
  const iMark1 = text.indexOf('开始导出')
  // ⚠ 探针必须唯一：先前这里写的是 `text.indexOf('heap 1.00 GB')`，
  // 它先命中了**窗口汇总行**里的「heap 1.00 GB–1.00 GB」（第 41 字），
  // 于是断言永远失败——代码是对的，错的是探针。定位用的字符串要带上下文，不能用裸读数。
  const iSample = text.indexOf('2026-11-03T06:01:00+08:00  heap')
  const iMark2 = text.indexOf('导出结束')
  assert.ok(iMark1 >= 0 && iSample > iMark1 && iMark2 > iSample, '按 ts 交错，而不是两段各排各的')
})

test('没有 mark 但既非采样也非标记的行，仍然是坏行（放宽不等于放水）', () => {
  const r = parseLines('{"ts":"2026-11-03T06:00:00+08:00","foo":1}\n{"totally":"garbage"}\n')
  assert.equal(r.lines.length, 0)
  assert.equal(r.marks.length, 0)
  assert.equal(r.bad, 2)
})
