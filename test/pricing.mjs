/**
 * dsh-daily-cost 计价自检（合成会话日志，不依赖真实用量）：
 *
 * 1. 在临时 DSH_HOME 下写入若干条 zstd 会话日志，模型名覆盖官方 API 名、官网版本显示名、
 *    中转前缀、旧模型名与用户自定义别名；
 * 2. 跑宿主半边，读回落盘快照；
 * 3. 断言每个模型的 priced 标记与金额，并确认非 DeepSeek 模型仍保持未定价/按 0 计。
 *
 * 时间为北京时间 2026-12-24（周四）10:00，全部落在高峰窗口，价格用高峰价。
 * 每条调用的用量固定为：未命中输入 1,000,000 / 命中输入 1,000,000 / 输出 1,000,000。
 *
 *   node test/pricing.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { pathToFileURL } from 'node:url'

const PEAK = Date.parse('2026-12-24T02:00:00Z') // 北京时间 10:00，周四高峰
const USAGE = {
  inputTokens: 1_000_000,
  outputTokens: 1_000_000,
  totalTokens: 3_000_000,
  cacheReadTokens: 1_000_000,
}

/** [会话目录名, 日志里的模型名, provider, 期望 priced, 期望金额（CNY，高峰）] */
const CASES = [
  ['flash-1214', 'DeepSeek-V4.1-Flash-1214', 'newapi', true, 10.04],
  ['flash-1017', 'DeepSeek-V4.1-Flash-1017', 'newapi', true, 10.04],
  ['flash-plain', 'DeepSeek-V4.1-Flash', 'newapi', true, 10.04],
  ['flash-legacy', 'deepseek-v4-flash', 'deepseek-official', true, 10.04],
  ['flash-prefixed', 'deepseek/DeepSeek-V4.1-Flash-1214', 'newapi', true, 10.04],
  ['flash-user-alias', 'relay/my-ds', 'newapi', true, 10.04],
  ['flash-versioned-api', 'deepseek-flash-1214', 'newapi', true, 10.04],
  ['flash-future-version', 'DeepSeek-V4.2-Flash-0301', 'newapi', true, 10.04],
  ['flash-vision-exp', 'DeepSeek-V4.1-Flash-Vision-Exp', 'newapi', true, 10.04],
  ['pro-0813', 'deepseek-v4-pro-0813', 'newapi', true, 36.3],
  ['custom-price', 'my-custom-model', 'newapi', true, 6],
  ['third-party', 'qwen3.8-flash', 'newapi', false, 0],
]

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-daily-cost-pricing-'))
const sessions = path.join(temp, 'sessions')
fs.mkdirSync(sessions, { recursive: true })

for (const [name, model, provider] of CASES) {
  const dir = path.join(sessions, name)
  fs.mkdirSync(dir, { recursive: true })
  const header = {
    type: 'request/header',
    seq: 1,
    time: PEAK,
    data: { header: { config: { provider, model } } },
  }
  const message = {
    type: 'assistant/message',
    seq: 2,
    time: PEAK,
    data: { usage: USAGE },
  }
  const lines = `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl.zstd'),
    zlib.zstdCompressSync(Buffer.from(lines, 'utf8')),
  )
}

process.env.DSH_HOME = temp
const { apply } = await import(pathToFileURL(path.join(import.meta.dirname, '..', 'index.js')).href)
const logs = []
apply(
  {
    logger: { info: (m) => logs.push(['info', m]), warn: (m) => logs.push(['warn', m]), error: (m) => logs.push(['error', m]) },
    effect: (fn) => fn(),
    connection: undefined,
    inject: () => {},
  },
  {
    refreshMs: 60000,
    writeSummaryFile: true,
    retainDays: 36500,
    defaultDays: 400,
    modelAliases: { 'Relay/My-DS': 'DEEPSEEK-FLASH' },
    prices: { 'my-custom-model': { cacheHit: 1, cacheMiss: 2, output: 3 } },
  },
)

const snapshotPath = path.join(temp, 'dsh-daily-cost', 'summary.json')
let summary = null
for (let i = 0; i < 400; i++) {
  await new Promise((resolve) => setTimeout(resolve, 50))
  if (!fs.existsSync(snapshotPath)) continue
  try {
    const candidate = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'))
    if (candidate?.scan?.foldedEvents >= CASES.length) {
      summary = candidate
      break
    }
  } catch {
    /* 还在写 */
  }
}

let failures = 0
const check = (fn, message) => {
  try {
    fn()
  } catch (error) {
    failures += 1
    console.error(`FAIL: ${message}\n  ${String(error?.message ?? error).split('\n').join('\n  ')}`)
  }
}

if (summary === null) {
  console.error('FAIL: 没有生成包含全部合成调用的快照')
  for (const [level, message] of logs) console.error(`  ${level}: ${message}`)
  failures += 1
} else {
  const byModel = new Map(summary.models.map((m) => [m.model, m]))
  for (const [name, model, , priced, cost] of CASES) {
    const row = byModel.get(model)
    check(() => assert.ok(row, `${name}: 快照里没有模型 ${model}`), `${name} 缺失`)
    if (!row) continue
    check(() => assert.equal(row.priced, priced), `${name}: ${model} priced=${row.priced}，期望 ${priced}`)
    check(() => assert.ok(Math.abs(row.cost - cost) < 1e-4), `${name}: ${model} cost=${row.cost}，期望 ${cost}`)
    check(() => assert.equal(row.calls, 1), `${name}: ${model} calls=${row.calls}，期望 1`)
    console.log(`${row.priced ? '已定价' : '未定价'}  ${model.padEnd(36)} ${summary.currency} ${row.cost.toFixed(4)}`)
  }
  // 固定日期的合成日志不能拿「今天」来对账，否则跨天运行就会失败；按北京日期 2026-12-24 取当天汇总。
  const syntheticDay = Array.isArray(summary.days) ? summary.days.find((d) => d.date === '2026-12-24') : undefined
  check(() => assert.ok(syntheticDay, 'days 里没有合成数据日期 2026-12-24'), '缺少 2026-12-24 日表')
  if (syntheticDay) {
    check(() => assert.equal(syntheticDay.cost, 132.66), `2026-12-24 cost=${syntheticDay.cost}，期望 132.66`)
  }
  check(() => assert.equal(summary.scan.lastError, null), `扫描出错：${summary.scan.lastError}`)
  console.log(`\n2026-12-24 合计：${summary.currency} ${syntheticDay?.cost ?? 0}（${syntheticDay?.calls ?? 0} 次调用）`)
}

try {
  fs.rmSync(temp, { recursive: true, force: true })
} catch {
  /* watcher 还占着目录时留给系统清理 */
}

if (failures > 0) {
  console.error(`\n${failures} 项不符合预期`)
  process.exit(1)
}
console.log('\nOK：模型别名、自定义别名/价格、未定价模型均按预期计价')
process.exit(0)
