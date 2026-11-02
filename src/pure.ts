/**
 * memsample 的纯函数层：**不读时钟、不碰文件系统**。
 *
 * 为什么单独一层：采样器的判据（一行长什么样、什么算 surge、按哪个日切文件、留几天）
 * 如果和 tick 混在一起，就只能靠「跑起来看行为」验证——而它恰恰是个**低频**采样器，
 * 一次跑起来要等 5 分钟才有一行。纯函数层让这些判据在毫秒级可测。
 *
 * 口径纪律（重要）：`heapUsed` 与 RSS 是**两个仪器**，量的是不同的东西。
 * 本文件只记录、不做任何归一化；把 `process.memoryUsage().rss` 与 `Get-Process` 的
 * WorkingSet 并列比较是错的（2026-11-03 实测踩过：旧记「web 1,324 MB」是 WorkingSet，
 * 而 06:02 的读数是 rss 2926 MB）。
 */

/** 一行采样记录。字段名刻意短：一天 288 行 × 保留 7 天，省下的字节是长期的。 */
export interface SampleLine {
  /** 本地时刻（带时区偏移）。用本地时间是为了「凌晨三点看一眼就知道是几点」。 */
  ts: string
  /** 进程启动至今秒数。跨进程重启不可比，但一眼能看出「这是同一个进程的第几分钟」。 */
  t: number
  heapUsed: number
  heapTotal: number
  external: number
  arrayBuffers: number
  rss: number
  /** 相对上一行的 heapUsed 增量（字节，可负）。首行为 null（没有可比对象就不编一个）。 */
  dHeap: number | null
  /** 涨幅 ≥ 阈值 ⇒ true。**只有涨才标**——跌 500 MB 不是事态。 */
  surge?: boolean
}

/** `process.memoryUsage()` 的形状（只取用到的字段，便于测试构造）。 */
export interface Usage {
  heapUsed: number
  heapTotal: number
  external: number
  arrayBuffers: number
  rss: number
}

/** 默认 surge 阈值：一次采样周期内涨 256 MB 就算异常。 */
export const SURGE_DEFAULT_BYTES = 256 * 1024 * 1024
/** 连续失败多少轮就停表（防自激：写不进去就别一直试）。 */
export const MAX_CONSECUTIVE_FAILURES = 5

const pad = (n: number): string => String(n).padStart(2, '0')

/**
 * 本地 ISO 时刻（含偏移），例：`2026-11-03T06:38:11+08:00`。
 * 不用 `toISOString()`：那是 UTC，凌晨看日志要心算 8 小时。
 */
export function localIso(nowMs: number): string {
  const d = new Date(nowMs)
  const offMin = -d.getTimezoneOffset()
  const sign = offMin >= 0 ? '+' : '-'
  const abs = Math.abs(offMin)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    + `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    + `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

/** 本地日键 `YYYY-MM-DD`——决定落哪个文件。按本地日切，跟我的一天对齐。 */
export function dayKey(nowMs: number): string {
  const d = new Date(nowMs)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 日键 → 文件名。 */
export function fileNameFor(day: string): string {
  return `mem-${day}.jsonl`
}

/** 文件名 → 日键；不符合命名返回 null（留存活裁剪只删自己认识的文件）。 */
export function dayFromFileName(file: string): string | null {
  const m = /^mem-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(file)
  return m === null ? null : m[1]!
}

/**
 * 造一行采样。
 * @param prev 上一行；首行为 null ⇒ `dHeap: null` 且不判 surge（没有可比对象就不下判断）。
 */
export function makeLine(
  nowMs: number,
  uptimeSec: number,
  usage: Usage,
  prev: SampleLine | null,
  surgeBytes: number = SURGE_DEFAULT_BYTES,
): SampleLine {
  const dHeap = prev === null ? null : usage.heapUsed - prev.heapUsed
  const line: SampleLine = {
    ts: localIso(nowMs),
    t: Math.round(uptimeSec),
    heapUsed: usage.heapUsed,
    heapTotal: usage.heapTotal,
    external: usage.external,
    arrayBuffers: usage.arrayBuffers,
    rss: usage.rss,
    dHeap,
  }
  if (dHeap !== null && dHeap >= surgeBytes) line.surge = true
  return line
}

/** 序列化成一行 JSONL（末尾带换行——追加写用）。 */
export function serializeLine(line: SampleLine): string {
  return JSON.stringify(line) + '\n'
}

/**
 * 解析采样文件内容。**容错是故意的**：进程被杀时最后一行可能是半截
 * （`appendFileSync` 单次写一般原子，但不该假设），半截行不该让整份历史读不出来。
 * @returns `lines` 解析成功的行（保持原序），`bad` 无法解析的行数（不静默丢证据）
 */
export function parseLines(text: string): { lines: SampleLine[]; bad: number } {
  const lines: SampleLine[] = []
  let bad = 0
  for (const raw of String(text).split('\n')) {
    const s = raw.trim()
    if (s.length === 0) continue
    try {
      const v = JSON.parse(s) as Record<string, unknown>
      if (typeof v['heapUsed'] !== 'number' || typeof v['ts'] !== 'string') { bad++; continue }
      lines.push(v as unknown as SampleLine)
    } catch { bad++ }
  }
  return { lines, bad }
}

/** 汇总读数：给「我到底在涨还是在平」一个能核的数字，而不是一串原始行。 */
export interface Summary {
  count: number
  from: string | null
  to: string | null
  windowMin: number
  heapUsed: { min: number; max: number; mean: number; last: number }
  rssLast: number
  surges: number
  /** 每小时的 heapUsed 净增（字节）。窗口短于 1 分钟或只有一个点时为 null（不编）。 */
  growthPerHour: number | null
}

export function summarize(lines: SampleLine[]): Summary {
  if (lines.length === 0) {
    return {
      count: 0, from: null, to: null, windowMin: 0,
      heapUsed: { min: 0, max: 0, mean: 0, last: 0 },
      rssLast: 0, surges: 0, growthPerHour: null,
    }
  }
  const first = lines[0]!
  const last = lines[lines.length - 1]!
  const heaps = lines.map((l) => l.heapUsed)
  const sum = heaps.reduce((a, b) => a + b, 0)
  // 时间窗用 ts 解析；解析失败退化为「按行数估」= 0 分钟（宁可不知道，不编造）
  const t0 = Date.parse(first.ts)
  const t1 = Date.parse(last.ts)
  const windowMin = Number.isFinite(t0) && Number.isFinite(t1) && t1 > t0 ? (t1 - t0) / 60000 : 0
  const growth = windowMin >= 1 ? Math.round(((last.heapUsed - first.heapUsed) / windowMin) * 60) : null
  return {
    count: lines.length,
    from: first.ts,
    to: last.ts,
    windowMin: Math.round(windowMin * 10) / 10,
    heapUsed: {
      min: Math.min(...heaps),
      max: Math.max(...heaps),
      mean: Math.round(sum / heaps.length),
      last: last.heapUsed,
    },
    rssLast: last.rss,
    surges: lines.filter((l) => l.surge === true).length,
    growthPerHour: growth,
  }
}

/**
 * 该删哪些日文件（留存裁剪）。
 * @param files 目录里的文件名
 * @param retainDays 保留最近多少天（含今天）
 * @param nowMs 现在
 * @returns 应删除的文件名（只含自己认识的 `mem-YYYY-MM-DD.jsonl`，别的一概不碰）
 */
export function staleFiles(files: string[], retainDays: number, nowMs: number): string[] {
  if (retainDays <= 0) return []
  const cutoff = dayKey(nowMs)
  const days = files
    .map((f) => ({ f, d: dayFromFileName(f) }))
    .filter((x): x is { f: string; d: string } => x.d !== null)
    .sort((a, b) => a.d.localeCompare(b.d))
  // 保留：日键 ≥ cutoff 往前 retainDays-1 天。用集合算，避免依赖「文件一定连续」。
  const keep = new Set<string>()
  const base = Date.parse(cutoff + 'T00:00:00')
  for (let i = 0; i < retainDays; i++) keep.add(dayKey(base - i * 86400000))
  return days.filter((x) => !keep.has(x.d)).map((x) => x.f)
}

/** 连续失败到阈值就该停表（而不是继续每 5 分钟写一次错误日志）。 */
export function shouldStop(failures: number): boolean {
  return failures >= MAX_CONSECUTIVE_FAILURES
}

/** 人类可读的字节量（报告用；避免 3 处各写一份换算）。 */
export function humanBytes(n: number): string {
  const abs = Math.abs(n)
  if (abs >= 1024 * 1024 * 1024) return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB'
  if (abs >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB'
  if (abs >= 1024) return (n / 1024).toFixed(0) + ' KB'
  return n + ' B'
}

/**
 * 把工具返回值渲染成给人读的一段文本（纯函数，便于测试）。
 *
 * ⚠ 这里有一条必须钉死的区分：**「没有 summary」≠「没有采样」**。
 * `summary` 只在 `action=tail` 时返回；`status` / `now` / `mark` 都不带它。
 * 早先把 `summary === undefined` 直接渲染成「（无采样）」，于是采样明明写成功了、
 * 工具却报「没有采样」—— 2026-11-03 第一次实跑就踩了，而且它极难被发现：
 * 它的样子与「插件真的没工作」完全一样。
 * 「空」与「读不到」长得一样，正是 `AGENTS.md` §3.3 要防的形态。
 */
export function renderView(v: Record<string, unknown>): string {
  const s = v['summary'] as Summary | undefined
  const last = v['last'] as SampleLine | undefined
  const lines = (v['lines'] as SampleLine[] | undefined) ?? []
  const rows = lines.map((l) => `  ${l.ts}  heap ${humanBytes(l.heapUsed)}  rss ${humanBytes(l.rss)}`
    + (l.surge === true ? '  ⚠ SURGE +' + humanBytes(l.dHeap ?? 0) : ''))
  const head = v['enabled'] === true
    ? `内存采样 · 周期 ${Math.round(Number(v['intervalMs'] ?? 0) / 1000)}s · ${String(v['file'] ?? '')}`
    : '内存采样未启用（dshHome 为空，或 enabled=false，或已停表）'
  const stopped = v['stopped'] === true ? `\n⛔ 已停表：${String(v['stopReason'] ?? '')}` : ''
  const err = typeof v['lastError'] === 'string' && v['lastError'] !== '' ? `\n⚠ 末次错误：${String(v['lastError'])}` : ''
  const hasWindow = s !== undefined && s.count > 0
  const sum = hasWindow && s !== undefined
    ? `\n窗口 ${s.windowMin} 分钟 / ${s.count} 行 · heap ${humanBytes(s.heapUsed.min)}–${humanBytes(s.heapUsed.max)}`
      + `（均 ${humanBytes(s.heapUsed.mean)}，末 ${humanBytes(s.heapUsed.last)}）· surge ${s.surges} 次`
      + (s.growthPerHour === null ? '' : ` · 净增 ${humanBytes(s.growthPerHour)}/小时`)
    : ''
  const hasLast = last !== undefined && typeof last.heapUsed === 'number'
  const lastLine = !hasWindow && hasLast
    ? `\n本进程最近一次采样：${last.ts}（启动后 ${last.t}s）heap ${humanBytes(last.heapUsed)} / rss ${humanBytes(last.rss)}`
    : ''
  const empty = !hasWindow && !hasLast ? '\n（本进程暂无采样记录）' : ''
  return head + stopped + err + sum + lastLine + empty + (rows.length > 0 ? '\n' + rows.join('\n') : '')
}
