/**
 * dsh-daily-cost 自检：节假日计价（对照实验，合成固定日志）。
 *
 * 同一批固定日志折两遍（消除真实日志实时增长导致的竞态）：
 *   A) 不列任何节假日；
 *   B) 把日志所在日期列为节假日（北京时间全天）。
 *
 * 若该日期原本同时有高峰（10:00）与空闲（12:30）调用，则：
 *   B.peak = 0
 *   B.offPeak = A.peak / 2 + A.offPeak   （A 的高峰部分减半，A 原本空闲的部分不变）
 *   B.cost = B.offPeak
 * 用量（调用数 / miss / hit / out）分毫不动。
 *
 * 注意：快照里的金额是 round(cost, 4) 的量化值，所以断言容差取 1e-3。
 *
 *   node test/holidays.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { pathToFileURL } from 'node:url'

const DAY = '2026-12-24' // 周四（北京时间）
const PEAK = Date.parse('2026-12-24T02:00:00Z') // 北京时间 10:00，高峰
const OFFPEAK = Date.parse('2026-12-24T04:30:00Z') // 北京时间 12:30，空闲
const USAGE = {
  inputTokens: 1_000_000,
  outputTokens: 1_000_000,
  totalTokens: 3_000_000,
  cacheReadTokens: 1_000_000,
}

const sessions = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-daily-cost-holidays-sessions-'))
const sessionDir = path.join(sessions, 'fixed-day')
fs.mkdirSync(sessionDir, { recursive: true })

const header = (seq, time) => ({
  type: 'request/header',
  seq,
  time,
  data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-flash' } } },
})
const message = (seq, time) => ({
  type: 'assistant/message',
  seq,
  time,
  data: {
    turn: 1,
    step: 1,
    message: {
      role: 'assistant',
      content: [],
      source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' },
    },
    usage: USAGE,
  },
})
const lines = [header(1, PEAK), message(2, PEAK), header(3, OFFPEAK), message(4, OFFPEAK)]
  .map((event) => JSON.stringify(event))
  .join('\n') + '\n'
fs.writeFileSync(
  path.join(sessionDir, 'session.v4.jsonl.zstd'),
  zlib.zstdCompressSync(Buffer.from(lines, 'utf8')),
)

const { apply } = await import(pathToFileURL(path.join(import.meta.dirname, '..', 'index.js')).href)

/** 用给定 holidays 折一遍固定日志，返回该日期在落盘快照里的明细。 */
async function fold(label, holidays) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-daily-cost-holidays-${label}-`))
  process.env.DSH_HOME = temp // 不放 sessions 子目录，避免 fs.watch 留住进程
  const logs = []
  apply(
    {
      logger: { info: (m) => logs.push(['info', m]), warn: (m) => logs.push(['warn', m]), error: (m) => logs.push(['error', m]) },
      effect: (fn) => fn(),
      connection: undefined,
      inject: () => {},
    },
    { extraSessionRoots: [sessions], writeSummaryFile: true, refreshMs: 60000, holidays, retainDays: 36500, defaultDays: 400 },
  )
  const snapshotPath = path.join(temp, 'dsh-daily-cost', 'summary.json')
  let summary = null
  for (let i = 0; i < 480; i++) {
    await new Promise((r) => setTimeout(r, 50))
    if (!fs.existsSync(snapshotPath)) continue
    try {
      const candidate = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'))
      if (candidate?.scan?.foldedEvents >= 2) { summary = candidate; break }
    } catch { /* 还在写 */ }
  }
  fs.rmSync(temp, { recursive: true, force: true })
  if (summary === null) throw new Error(`${label}: 没有生成快照`)
  return summary
}

const withoutHoliday = await fold('none', [])
const withHoliday = await fold('holiday', [DAY])

const pick = (s) => {
  const day = (s.days ?? []).find((d) => d.date === DAY)
  if (!day) throw new Error(`快照里没有 ${DAY}`)
  return {
    cost: day.cost,
    peak: day.costPeak,
    offPeak: day.costOffPeak,
    calls: day.calls,
    miss: day.tokens.miss,
    hit: day.tokens.hit,
    out: day.tokens.out,
  }
}

const a = pick(withoutHoliday)
const b = pick(withHoliday)

console.log(`日期（北京）: ${DAY}`)
console.log('A 不列节假日 :', JSON.stringify(a))
console.log('B 列为节假日 :', JSON.stringify(b))
console.log(`A.peakRule.holidays = ${JSON.stringify(withoutHoliday.peakRule.holidays)}`)
console.log(`B.peakRule.holidays = ${JSON.stringify(withHoliday.peakRule.holidays)}`)

let failures = 0
const fail = (m) => { failures += 1; console.error(`FAIL: ${m}`) }
const ok = (c, m) => { if (!c) fail(m) }
const TOL = 1e-3

ok(a.calls === 2 && b.calls === 2, `调用数应为 2：A=${a.calls} B=${b.calls}`)
ok(a.calls === b.calls, `两次调用数应相同：${a.calls} vs ${b.calls}`)
ok(a.miss === b.miss && a.hit === b.hit && a.out === b.out, '两次 token 数应相同（holidays 不应影响用量）')
ok(a.cost > 0, 'A 金额应为正')
ok(a.peak > 0, `A 应包含高峰调用（peak=${a.peak}）`)
ok(a.offPeak > 0, `A 应包含空闲调用（offPeak=${a.offPeak}）`)
ok(Math.abs(a.peak + a.offPeak - a.cost) < TOL, `A 高峰+空闲应等于总价：${a.peak} + ${a.offPeak} != ${a.cost}`)
ok(b.peak === 0, `B 应无高峰金额：peak=${b.peak}`)
ok(Math.abs(b.offPeak - (a.peak / 2 + a.offPeak)) < TOL, `B 应为 A 高峰减半 + A 空闲：${b.offPeak} vs ${a.peak / 2 + a.offPeak}`)
ok(Math.abs(b.cost - b.offPeak) < TOL, `B 总价应等于空闲金额：${b.cost} vs ${b.offPeak}`)

fs.rmSync(sessions, { recursive: true, force: true })

if (failures === 0) console.log(`\nOK：holidays 生效 —— 把 ${DAY} 列为节假日使高峰金额归零，总价从 ${a.cost} 变为 ${b.cost}，token 数不变`)
else console.error(`\n${failures} 项不符合预期`)

process.exit(failures === 0 ? 0 : 1)
