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
  /** 进程启动至今秒数。跨进程不可比——它同时也是**重启信号**：`t` 回落即换了进程。 */
  t: number
  /**
   * 采样进程的 pid（2026-11-03 上线当天补）。
   * ⚠ 没有它，「窗口净增」会把两次重启之间算成**一次连续变化**：首跑 8 行跨两个进程，
   * 报出「净增 3.45 GB/小时」；而真相是前一个进程已回落到 141 MB、后一个刚走完开机峰。
   * 这正是我刚记下的那条教训（仪器不标注自己的边界 ⇒ 读数看着权威其实是拼接出来的）。
   * 缺字段的老行靠 `t` 回落兜底，见 `segmentLines`。
   */
  pid?: number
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

/** `action="mark"` 写的标记行：只有时刻与说明，不带读数（采样器不猜「当时在做什么」）。 */
export interface MarkLine {
  ts: string
  mark: string
}

/** 默认 surge 阈值：一次采样周期内涨 256 MB 就算异常。 */
export const SURGE_DEFAULT_BYTES = 256 * 1024 * 1024
/**
 * 折算「每小时趋势」所需的最短窗口（分钟）。短于它就**不给速率**。
 * 为什么要有这个闸：5 分钟视窗里两行之差 × 12 就能报出「净增 8.79 GB/小时」，
 * 那个数不是趋势，是**开机峰的形状被当成斜率**。宁可写「样本不足」，也不给一个会被引用的错数。
 */
export const MIN_TREND_WINDOW_MIN = 30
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
  pid?: number,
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
  // 条件赋值而不是写字面量：`pid: undefined` 会让 `'pid' in line` 为真，
  // 而「没有 pid」与「pid 恰好是 undefined」该长得不一样。
  if (pid !== undefined) line.pid = pid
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
 *
 * ⚠ 标记行（`{ts, mark}`）必须与坏行分开：它**是本工具自己写的合法行**。
 * 早先把它一并算进 `bad`，于是「我自己写的标记」被报成「读不懂的行」——
 * 同族错误：把合法数据当成坏数据，读数就永远比真相难看，且没人会去查。
 * @returns `lines` 采样行（保持原序），`marks` 标记行，`bad` 真正无法解析的行数
 */
export function parseLines(text: string): { lines: SampleLine[]; marks: MarkLine[]; bad: number } {
  const lines: SampleLine[] = []
  const marks: MarkLine[] = []
  let bad = 0
  for (const raw of String(text).split('\n')) {
    const s = raw.trim()
    if (s.length === 0) continue
    try {
      const v = JSON.parse(s) as Record<string, unknown>
      if (typeof v['heapUsed'] === 'number' && typeof v['ts'] === 'string') {
        lines.push(v as unknown as SampleLine)
        continue
      }
      if (typeof v['mark'] === 'string' && typeof v['ts'] === 'string') {
        marks.push({ ts: v['ts'], mark: v['mark'] })
        continue
      }
      bad++
    } catch { bad++ }
  }
  return { lines, marks, bad }
}

/**
 * 从一行反推「这个进程是何时启动的」：`ts - t`。
 *
 * 这是每行都自带、却一直没被用起来的隐性锚点：**同一个进程的所有采样行都会
 * 估算出同一个启动时刻**（误差只来自 ts 的秒截断与 t 的取整），换了进程它就跳一次。
 * 比「t 有没有回落」强得多——老文件里真实出现过 `t=2` 接 `t=2` 的两次独立挂载
 * （预检的组合试运行也会挂载插件并采一行），回落判据在那里**一声不响地漏掉**。
 */
export function procStartMs(l: SampleLine): number | null {
  const ts = Date.parse(l.ts)
  if (!Number.isFinite(ts)) return null
  if (typeof l.t !== 'number' || !Number.isFinite(l.t)) return null
  return ts - l.t * 1000
}

/** 判定「这两行是不是同一个进程」时允许的启动时刻误差（毫秒）。 */
export const PROC_BOUNDARY_TOLERANCE_MS = 5000

/**
 * 把采样行按**进程边界**切段。三种信号任一指认重启即可：
 * ① `pid` 变化（新行才带它）② 反推启动时刻跳变（`procStartMs`）③ `t` 回落。
 *
 * 为什么必须有这一步：采样文件是**跨进程共享**的追加日志，而「涨了多少」只在
 * 同一个进程内才有意义。两个进程首尾相接时，`last - first` 算出来的是一个
 * **不存在的量**（前一个进程回落 + 后一个进程开机峰），却长得和趋势一样。
 */
export function segmentLines(lines: SampleLine[]): SampleLine[][] {
  const segs: SampleLine[][] = []
  let cur: SampleLine[] = []
  for (const l of lines) {
    const prev = cur.length === 0 ? null : cur[cur.length - 1]!
    if (prev !== null) {
      const pidChanged = typeof l.pid === 'number' && typeof prev.pid === 'number' && l.pid !== prev.pid
      const a = procStartMs(prev)
      const b = procStartMs(l)
      const startJumped = a !== null && b !== null && Math.abs(b - a) > PROC_BOUNDARY_TOLERANCE_MS
      const uptimeFell = typeof l.t === 'number' && typeof prev.t === 'number' && l.t < prev.t
      if (pidChanged || startJumped || uptimeFell) {
        segs.push(cur)
        cur = []
      }
    }
    cur.push(l)
  }
  if (cur.length > 0) segs.push(cur)
  return segs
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
  /** 全程（本段内）每小时 heapUsed 净增。窗口 < `MIN_TREND_WINDOW_MIN` 或只有一个点时为 null（不编）。 */
  growthPerHour: number | null
  /** 本段内的堆峰（第一次取到最大值的那一行）。没有可比对象时 null。 */
  peak: { ts: string; t: number; heapUsed: number } | null
  /**
   * 峰后每小时 heapUsed 变化（**回答「是不是缓慢泄漏」的那个数**）。
   * 为负 = 峰后已经在回落 ⇒ 不是泄漏。峰后时长 < `MIN_TREND_WINDOW_MIN` 时为 null。
   */
  afterPeakPerHour: number | null
  /** 本段所属进程 pid（老行没有这个字段 ⇒ null）。 */
  pid: number | null
  /** 输入里一共有几段（几个进程）。>1 说明窗口跨了重启。 */
  segments: number
  /** 被排除在前面的行数（属更早的进程，不参与上面的所有统计）。 */
  excludedBefore: number
}

/**
 * 汇总。**只统计最后一段**（当前进程）——跨重启相减是无意义的，见 `segmentLines`。
 * 前面各段的行数通过 `excludedBefore` 显式报出来，绝不静默丢弃。
 */
export function summarize(all: SampleLine[]): Summary {
  const segs = segmentLines(all)
  const lines = segs.length === 0 ? [] : segs[segs.length - 1]!
  const segments = segs.length
  const excludedBefore = all.length - lines.length

  if (lines.length === 0) {
    return {
      count: 0, from: null, to: null, windowMin: 0,
      heapUsed: { min: 0, max: 0, mean: 0, last: 0 },
      rssLast: 0, surges: 0, growthPerHour: null,
      peak: null, afterPeakPerHour: null,
      pid: null, segments, excludedBefore,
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
  const growth = windowMin >= MIN_TREND_WINDOW_MIN
    ? Math.round(((last.heapUsed - first.heapUsed) / windowMin) * 60)
    : null

  // 峰值：取**第一次**达到最大值的行（并列时取最早的，因为「什么时候到的顶」比「末尾又碰了一次顶」更有信息）
  let peakIdx = 0
  for (let i = 1; i < lines.length; i++) if (lines[i]!.heapUsed > lines[peakIdx]!.heapUsed) peakIdx = i
  const peakLine = lines[peakIdx]!
  const tp = Date.parse(peakLine.ts)
  const afterPeakMin = Number.isFinite(tp) && Number.isFinite(t1) && t1 > tp ? (t1 - tp) / 60000 : 0
  const afterPeak = afterPeakMin >= MIN_TREND_WINDOW_MIN
    ? Math.round(((last.heapUsed - peakLine.heapUsed) / afterPeakMin) * 60)
    : null

  const pid = typeof last.pid === 'number' ? last.pid : null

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
    peak: { ts: peakLine.ts, t: peakLine.t, heapUsed: peakLine.heapUsed },
    afterPeakPerHour: afterPeak,
    pid,
    segments,
    excludedBefore,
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
  const marks = (v['marks'] as MarkLine[] | undefined) ?? []
  // 采样行与标记行放进同一条时间线：标记的用途就是「按 ts 对齐那一刻我在做什么」，
  // 分成两段各排各的，对齐工作就丢回给我自己了。
  const timeline = [
    ...lines.map((l) => ({
      ts: l.ts,
      text: `  ${l.ts}  heap ${humanBytes(l.heapUsed)}  rss ${humanBytes(l.rss)}`
        + `  (t=${l.t}s${typeof l.pid === 'number' ? ` pid=${l.pid}` : ''})`
        + (l.surge === true ? '  ⚠ SURGE +' + humanBytes(l.dHeap ?? 0) : ''),
    })),
    ...marks.map((m) => ({ ts: m.ts, text: `  ${m.ts}  ──── ${m.mark}` })),
  ].sort((a, b) => a.ts.localeCompare(b.ts)).map((x) => x.text)
  const head = v['enabled'] === true
    ? `内存采样 · 周期 ${Math.round(Number(v['intervalMs'] ?? 0) / 1000)}s · ${String(v['file'] ?? '')}`
    : '内存采样未启用（dshHome 为空，或 enabled=false，或已停表）'
  const stopped = v['stopped'] === true ? `\n⛔ 已停表：${String(v['stopReason'] ?? '')}` : ''
  const err = typeof v['lastError'] === 'string' && v['lastError'] !== '' ? `\n⚠ 末次错误：${String(v['lastError'])}` : ''
  const hasWindow = s !== undefined && s.count > 0
  const trend = hasWindow && s !== undefined
    ? (s.growthPerHour === null
      ? ` · 全程趋势样本不足（窗口 <${MIN_TREND_WINDOW_MIN} 分钟，不给每小时折算）`
      : ` · 全程净增 ${humanBytes(s.growthPerHour)}/小时`)
    : ''
  // 跨重启必须**显式**报出来：这两个进程的读数不是同一根曲线上的两点。
  const segNote = hasWindow && s !== undefined && s.segments > 1
    ? `\n⚠ 窗口里有 ${s.segments} 个进程：只统计最后一段（pid ${s.pid ?? '未知'}，${s.count} 行），`
      + `前面 ${s.excludedBefore} 行属其它进程、已排除（跨重启相减没有意义）`
    : ''
  const peakNote = hasWindow && s !== undefined && s.peak !== null
    ? `\n峰 ${s.peak.ts}（启动后 ${s.peak.t}s，${humanBytes(s.peak.heapUsed)}）之后：`
      + (s.afterPeakPerHour === null
        ? `峰后不足 ${MIN_TREND_WINDOW_MIN} 分钟，斜率先不下判断`
        : (s.afterPeakPerHour <= 0
          ? `${humanBytes(s.afterPeakPerHour)}/小时（**在回落**，不是缓慢泄漏）`
          : `${humanBytes(s.afterPeakPerHour)}/小时（仍在涨）`))
    : ''
  const sum = hasWindow && s !== undefined
    ? `\n窗口 ${s.windowMin} 分钟 / ${s.count} 行 · heap ${humanBytes(s.heapUsed.min)}–${humanBytes(s.heapUsed.max)}`
      + `（均 ${humanBytes(s.heapUsed.mean)}，末 ${humanBytes(s.heapUsed.last)}）· surge ${s.surges} 次`
      + trend + segNote + peakNote
    : ''
  const hasLast = last !== undefined && typeof last.heapUsed === 'number'
  const lastLine = !hasWindow && hasLast
    ? `\n本进程最近一次采样：${last.ts}（启动后 ${last.t}s）heap ${humanBytes(last.heapUsed)} / rss ${humanBytes(last.rss)}`
    : ''
  // ⚠ 第三处同形缺陷（2026-11-03 首次真用 `action=mark` 时撞上）：标记**写成功了**，
  // 而渲染走了「什么都没有」的分支，回一句「（本进程暂无采样记录）」——同一份文件里
  // 第三次出现「做了某件事，工具却说没做」。凡是「动作成功」的返回值，必须说出做了什么。
  const mark = typeof v['mark'] === 'string' ? v['mark'] : ''
  const markLine = mark !== '' && v['ok'] !== false ? `\n已写入标记：${mark}` : ''
  const empty = !hasWindow && !hasLast && markLine === '' ? '\n（本进程暂无采样记录）' : ''
  return head + stopped + err + sum + lastLine + markLine + empty + (timeline.length > 0 ? '\n' + timeline.join('\n') : '')
}
