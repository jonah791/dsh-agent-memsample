/**
 * dsh-agent-memsample：web 进程内存的**连续**采样侧车。
 *
 * 存在理由（t-fd93f73a）：崩溃是 4,093 MB 活堆（mu=0.012），而原计划的堆快照装置**从未装上**
 * （活进程命令行里没有 `--heapsnapshot-near-heap-limit`/`--diagnostic-dir`，全仓 grep `heapsnapshot` 零命中）
 * ⇒「等真崩再取快照」既不确定何时发生，也解释不了已经发生过的峰。
 * 预检第⑧项只在「重启前」那一刻取值，而峰可能出现在任何时候（压缩 / 导出 / 会话加载）。
 *
 * 本插件补的就是那个缺口：**每 N 分钟**落一行四个读数，涨幅超阈值单独标 `surge`。
 * 「峰发生时正在做什么」不在这里猜 —— 采样只提供**时间戳**，会话日志提供那一刻的施工记录，
 * 两者按 ts 对齐即得答案。我不在插件里编「当时大概在压缩」这种话。
 *
 * ⚠ 防自激（2026-10-03 事故：某插件补挂后自激写了 2.31M 行 / 439 MB，烧 34% 单核累计 10.8 小时）：
 *   ① 有界 —— 按本地日切文件，只保留最近 `retainDays` 天；
 *   ② 退避 —— 连续失败 `MAX_CONSECUTIVE_FAILURES` 轮就**停表**并只留一次日志（不是每轮一条）；
 *   ③ 可停 —— `enabled:false` 不装表；timer 走 `ctx.effect` 的 disposer，卸载即清；
 *   ④ 不拖主流程 —— 每次写都包 try/catch，采样失败绝不让宿主抛错。
 *
 * @module dsh-agent-memsample
 */
import { appendFileSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  MAX_CONSECUTIVE_FAILURES,
  SURGE_DEFAULT_BYTES,
  dayKey,
  fileNameFor,
  humanBytes,
  localIso,
  makeLine,
  parseLines,
  renderView,
  serializeLine,
  shouldStop,
  staleFiles,
  summarize,
  type SampleLine,
} from './pure.ts'

export const name = 'agent-memsample'
export const inject = ['tools']

export interface Config {
  /** 总开关。false ⇒ 完全不装表、不写盘（工具仍在，但只报「未启用」）。 */
  enabled: boolean
  /** DSH_HOME；留空则读环境变量。两处都没有 ⇒ 不启用（并留一条日志，不静默）。 */
  dshHome: string
  /** 采样周期（ms）。最小 60000 —— 短于 1 分钟的采样对本问题没有增量信息，只是更多噪音。 */
  intervalMs: number
  /** 单周期 heapUsed 涨幅阈值（字节）。超过即标 surge。 */
  surgeBytes: number
  /** 保留多少天的日文件。0 = 不裁剪（不建议：会无界增长）。 */
  retainDays: number
  /** `mem_sample(action="tail")` 的默认返回行数。 */
  defaultTail: number
}

export const Config = z.object({
  enabled: z.boolean().default(true),
  dshHome: z.string().default(''),
  intervalMs: z.number().default(300_000),
  surgeBytes: z.number().default(SURGE_DEFAULT_BYTES),
  retainDays: z.number().default(7),
  defaultTail: z.number().default(20),
})

/** 采样器运行时状态（只活在本进程里；历史在文件里）。 */
interface State {
  last: SampleLine | null
  failures: number
  stopped: boolean
  stopReason: string
  ticks: number
  lastError: string
  lastSurge: SampleLine | null
}

export function apply(ctx: Context, config: Config): void {
  const logger = ctx.logger('memsample')
  const dshHome = config.dshHome || process.env['DSH_HOME'] || ''
  const intervalMs = Math.max(60_000, Number(config.intervalMs) || 300_000)
  const retainDays = Math.max(0, Number(config.retainDays) || 0)
  const surgeBytes = Number(config.surgeBytes) || SURGE_DEFAULT_BYTES
  const defaultTail = Math.max(1, Number(config.defaultTail) || 20)
  const dir = dshHome === '' ? '' : join(dshHome, 'mem-samples')

  const state: State = {
    last: null, failures: 0, stopped: false, stopReason: '',
    ticks: 0, lastError: '', lastSurge: null,
  }

  const enabled = config.enabled && dir !== ''
  if (!enabled) {
    logger.info(config.enabled
      ? '未启用：dshHome 未配置且 DSH_HOME 为空（不写盘，也不装表）'
      : '未启用（config.enabled=false）')
  }

  /** 当前应当写入的文件。按本地日切。 */
  const fileNow = (nowMs: number): string => join(dir, fileNameFor(dayKey(nowMs)))

  /** 留存裁剪：只删自己认识的文件名，失败不影响采样。 */
  const prune = (nowMs: number): void => {
    if (retainDays <= 0) return
    try {
      const stale = staleFiles(readdirSync(dir), retainDays, nowMs)
      for (const f of stale) rmSync(join(dir, f), { force: true })
      if (stale.length > 0) logger.info(`留存裁剪：删除 ${stale.length} 个过期日文件（保留 ${retainDays} 天）`)
    } catch (err) {
      state.lastError = 'prune: ' + (err instanceof Error ? err.message : String(err))
    }
  }

  /**
   * 采一行并落盘。
   * @param why 'start' 应用时首采 / 'timer' 周期 / 'manual' 工具触发
   * @returns 成功与否 + 行（失败时带错误）。**永不抛。**
   */
  const sample = (why: 'start' | 'timer' | 'manual'): { ok: boolean; line?: SampleLine; error?: string } => {
    if (state.stopped) return { ok: false, error: '采样已停：' + state.stopReason }
    if (dir === '') return { ok: false, error: '未启用：dshHome 为空' }
    try {
      const nowMs = Date.now()
      // pid 是「这一行属于哪个进程」的唯一真源：采样文件跨进程共享，缺了它
      // 「窗口净增」会把重启前后的两段接成一根假曲线（2026-11-03 首跑就踩）。
      const line = makeLine(nowMs, process.uptime(), process.memoryUsage(), state.last, surgeBytes, process.pid)
      mkdirSync(dir, { recursive: true })
      appendFileSync(fileNow(nowMs), serializeLine(line), { encoding: 'utf8' })
      state.last = line
      state.ticks++
      state.failures = 0
      if (line.surge === true) {
        state.lastSurge = line
        logger.warn(`surge：heapUsed 单周期 +${humanBytes(line.dHeap ?? 0)} ⇒ ${humanBytes(line.heapUsed)}（自启动 ${line.t}s）`)
      }
      if (why !== 'timer') logger.info(`采样(${why})：heapUsed ${humanBytes(line.heapUsed)} / rss ${humanBytes(line.rss)}`)
      // 首采时顺手裁剪一次（跨日由下一次进程启动处理；不为此在每 tick 里 readdir）
      if (state.ticks === 1) prune(nowMs)
      return { ok: true, line }
    } catch (err) {
      state.failures++
      state.lastError = err instanceof Error ? err.message : String(err)
      // ⚠ 只在第 1 次与到阈值那一次留日志：连续失败时每轮打一条会把日志刷成噪音（自激的另一种形态）
      if (state.failures === 1) logger.warn('采样写盘失败：' + state.lastError)
      if (shouldStop(state.failures)) {
        state.stopped = true
        state.stopReason = `连续 ${state.failures} 轮失败，已停表（末次：${state.lastError}）`
        logger.error(state.stopReason + '。重启或手动 mem_sample(action="now") 前不会自动恢复。')
      }
      return { ok: false, error: state.lastError }
    }
  }

  // 挂载即采一行：让「插件到底有没有活着」立刻可判（而不是等 5 分钟）。
  if (enabled) sample('start')

  if (enabled) {
    ctx.effect(() => {
      const timer = setInterval(() => { sample('timer') }, intervalMs)
      // unref：采样器不该成为「让进程活着」的理由。宿主该退就退，我跟着走。
      timer.unref()
      return () => { clearInterval(timer) }
    })
  }

  ctx.tools.register(defineTool({
    name: 'mem_sample',
    deferLoading: true,
    description: '内存连续采样侧车的读数口。action=tail 读最近 N 行并给出窗口汇总（min/max/mean/surge 次数/峰值与峰后斜率）；'
      + 'action=now 立刻采一行（用于「做重活前后各采一次」把峰夹住）；action=mark 写一行带 note 的标记（事后按 ts 对齐「那时我在做什么」）；'
      + 'action=status 看采样器自身状态（周期/文件/是否已停表）。'
      + '⚠ 汇总**只统计最后一个进程那一段**，跨重启的行会报为「已排除」而不是接成一条曲线；'
      + '窗口短于 30 分钟时不给每小时折算（不然开机峰会被算成斜率）。'
      + '⚠ 只报读数，不下因果判断 —— 峰与「当时在做什么」的对齐靠 ts 与会话日志，不靠猜。',
    parameters: {
      action: { type: 'string', enum: ['tail', 'now', 'mark', 'status'], description: '默认 tail' },
      limit: { type: 'number', description: 'tail 返回行数（默认取自配置，上限 500）' },
      note: { type: 'string', description: 'mark 用的说明文字（≤200 字）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          action: { type: 'string', required: true },
          file: { type: 'string' },
          enabled: { type: 'boolean', required: true },
          intervalMs: { type: 'number' },
          stopped: { type: 'boolean' },
          stopReason: { type: 'string' },
          lastError: { type: 'string' },
          lines: { type: 'array', items: { type: 'object', additionalProperties: true } },
          marks: { type: 'array', items: { type: 'object', additionalProperties: true } },
          badLines: { type: 'number' },
          summary: { type: 'object', additionalProperties: true },
          last: { type: 'object', additionalProperties: true },
          lastSurge: { type: 'object', additionalProperties: true },
          mark: { type: 'string' },
        },
      },
      // 渲染逻辑住在 pure.ts 的 renderView 里：它包含一条必须被测试钉住的区分
      // （「没有 summary」≠「没有采样」），放在这里就只能靠重启后肉眼验收。
      render: (_args: unknown, v: Record<string, unknown>) => [{ type: 'text', text: renderView(v) }],
    },
    // 返回类型写 any：value 形状由 `output.schema` 在运行时校验（见 normalize 的注释），
    // 类型层若强行对齐 schema 的推演结果，反而要在每个 return 处做一次无意义的断言。
    async execute(args: { action?: string; limit?: number; note?: string }): Promise<any> {
      const action = typeof args.action === 'string' ? args.action : 'tail'
      const base = {
        action,
        enabled: enabled && !state.stopped,
        intervalMs,
        file: dir === '' ? '' : fileNow(Date.now()),
        stopped: state.stopped,
        stopReason: state.stopReason,
        lastError: state.lastError,
      }

      if (action === 'status') {
        return normalize({ ...base, ok: true, last: state.last ?? {}, lastSurge: state.lastSurge ?? {} })
      }

      if (action === 'now') {
        const r = sample('manual')
        return normalize({ ...base, ok: r.ok, last: r.line ?? state.last ?? {}, lastError: r.error ?? state.lastError })
      }

      if (action === 'mark') {
        // 标记行：只有 ts + note，不带读数。用途是「事后按 ts 对齐」——采样器不猜当时在做什么。
        const note = String(args.note ?? '').slice(0, 200)
        if (dir === '') return normalize({ ...base, ok: false, mark: note, lastError: '未启用' })
        try {
          mkdirSync(dir, { recursive: true })
          appendFileSync(fileNow(Date.now()), JSON.stringify({ ts: localIso(Date.now()), mark: note }) + '\n', { encoding: 'utf8' })
          // 带上 last：让「写成功了」与「采样器本身还活着」在同一屏里可判
          return normalize({ ...base, ok: true, mark: note, last: state.last ?? {} })
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          state.lastError = msg
          return normalize({ ...base, ok: false, mark: note, lastError: msg })
        }
      }

      // tail（默认）：读最近一个有内容的日文件
      if (dir === '') return normalize({ ...base, ok: false, lines: [], summary: summarize([]) })
      const want = Math.min(500, Math.max(1, Number(args.limit) || defaultTail))
      try {
        const files = readdirSync(dir).filter((f) => /^mem-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort()
        const target = files.length === 0 ? '' : join(dir, files[files.length - 1]!)
        if (target === '') return normalize({ ...base, ok: true, lines: [], badLines: 0, summary: summarize([]) })
        const parsed = parseLines(readFileSync(target, 'utf8'))
        const tail = parsed.lines.slice(-want)
        // 标记行与本窗口对齐（同一 want 上限）：它们的用途就是和采样行按 ts 排到一条时间线上
        const marks = parsed.marks.slice(-want)
        return normalize({
          ...base,
          file: target,
          ok: true,
          lines: tail,
          marks,
          badLines: parsed.bad,
          summary: summarize(tail),
          last: state.last ?? {},
          lastSurge: state.lastSurge ?? {},
        })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        state.lastError = msg
        return normalize({ ...base, ok: false, lines: [], lastError: msg })
      }
    },
  }))
}

/**
 * 工具执行结果必须是合法 JSON（省略键、永不写 `field: undefined`）。
 * 用一个显式的归一化步骤，而不是逐处小心 —— 2026-11-02 已经因为 `undefined` 踩过一次。
 *
 * ⚠ 为什么返回类型要显式断言：`defineTool` 从 `output.schema` 反推 value 类型，
 * 而 JSON 往返之后的形状是运行时才确定的。这里用一次 `as unknown as` 把两者接上，
 * 依据是：**形状由 `output.schema` 在运行时校验**，类型层只是给调用方看的提示。
 * 换句话说，我不是在绕过检查，是把检查放在了它真正生效的地方。
 */
function normalize(v: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, val] of Object.entries(v)) {
    if (val === undefined) continue
    out[k] = val
  }
  return JSON.parse(JSON.stringify(out)) as Record<string, unknown>
}
