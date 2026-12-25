/**
 * dsh-daily-cost 自检：官方 / 非官方分开计费（合成会话日志，不依赖真实用量）。
 *
 * 1. 在临时 DSH_HOME 下写入若干合成 zstd 会话日志：
 *    - provider = deepseek-official / deepseek-account → 官方桶；
 *    - 其它 provider（中转、第三方）→ 非官方桶；
 *    - assistant/message 的 message.source.provider 优先于 request/header.config.provider；
 *    - 没有 source 的旧日志回退到最近的 request/header.config；
 *    - 非官方调用仍按 DeepSeek 模型价目表估算，查不到价目的模型 priced=false、金额 0。
 * 2. 跑宿主半边，读回落盘快照。
 * 3. 断言 today/day/window/models 里的官方与非官方桶、费用与调用数互不混算。
 *
 * 时间固定为北京时间 2026-12-24（周四）10:00，全部落在高峰窗口。
 * 每条调用的用量固定为：未命中输入 1,000,000 / 命中输入 1,000,000 / 输出 1,000,000。
 *
 *   node test/providers.mjs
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

/**
 * [会话名, header provider, header model, source provider|null, source model|null, 期望桶, 期望 priced, 期望金额]
 * source 为 null 时不写 message.source，走 header 回退。
 */
const CASES = [
  ['official-flash', 'deepseek-official', 'deepseek-flash', 'deepseek-official', 'deepseek-flash', 'official', true, 10.04],
  ['official-account-pro', 'deepseek-account', 'deepseek-v4-pro-0813', 'deepseek-account', 'deepseek-v4-pro-0813', 'official', true, 36.3],
  ['relay-flash', 'news', 'DeepSeek-V4.1-Flash-1017', 'news', 'DeepSeek-V4.1-Flash-1017', 'nonOfficial', true, 10.04],
  ['newapi-flash', 'newapi-account', 'deepseek-v4-flash', 'newapi-account', 'deepseek-v4-flash', 'nonOfficial', true, 10.04],
  ['relay-gpt', 'news', 'gpt-5.6', 'news', 'gpt-5.6', 'nonOfficial', false, 0],
  // header 是官方，但这一条 assistant/message 的 source 是 news，必须归非官方、按 source 的模型计。
  ['source-wins', 'deepseek-official', 'deepseek-v4-pro-0813', 'news', 'deepseek-flash', 'nonOfficial', true, 10.04],
  ['legacy-no-source', 'guxiaozhi', 'DeepSeek-V4.1-Flash-1214', null, null, 'nonOfficial', true, 10.04],
]

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-daily-cost-providers-'))
const sessions = path.join(temp, 'sessions')
fs.mkdirSync(sessions, { recursive: true })

for (const [name, provider, model, sourceProvider, sourceModel] of CASES) {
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
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'assistant',
        content: [],
        ...(sourceProvider === null ? {} : {
          source: { kind: 'model', provider: sourceProvider, model: sourceModel },
        }),
      },
      usage: USAGE,
    },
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
  { refreshMs: 60000, writeSummaryFile: true, retainDays: 36500, defaultDays: 400 },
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
  const officialCost = CASES.filter(([, , , , , bucket]) => bucket === 'official').reduce((sum, c) => sum + c[7], 0)
  const nonOfficialCost = CASES.filter(([, , , , , bucket]) => bucket === 'nonOfficial').reduce((sum, c) => sum + c[7], 0)
  const officialCalls = CASES.filter(([, , , , , bucket]) => bucket === 'official').length
  const nonOfficialCalls = CASES.filter(([, , , , , bucket]) => bucket === 'nonOfficial').length

  check(() => assert.deepEqual(summary.officialProviders, ['deepseek-official', 'deepseek-account']), 'officialProviders 默认列表不对')
  check(() => assert.ok(summary.all?.official, 'all 缺少 official 桶'), 'all.official 不存在')
  check(() => assert.ok(summary.all?.nonOfficial, 'all 缺少 nonOfficial 桶'), 'all.nonOfficial 不存在')
  if (summary.all?.official && summary.all?.nonOfficial) {
    check(() => assert.equal(summary.all.official.calls, officialCalls), `all.official.calls=${summary.all.official.calls}，期望 ${officialCalls}`)
    check(() => assert.equal(summary.all.nonOfficial.calls, nonOfficialCalls), `all.nonOfficial.calls=${summary.all.nonOfficial.calls}，期望 ${nonOfficialCalls}`)
    check(() => assert.ok(Math.abs(summary.all.official.cost - officialCost) < 1e-4), `all.official.cost=${summary.all.official.cost}，期望 ${officialCost}`)
    check(() => assert.ok(Math.abs(summary.all.nonOfficial.cost - nonOfficialCost) < 1e-4), `all.nonOfficial.cost=${summary.all.nonOfficial.cost}，期望 ${nonOfficialCost}`)
    check(() => assert.ok(Math.abs(summary.all.cost - (officialCost + nonOfficialCost)) < 1e-4), `all.cost=${summary.all.cost}，期望 ${officialCost + nonOfficialCost}`)
    check(() => assert.equal(summary.all.official.tokens.miss, 1_000_000 * officialCalls), 'official tokens 不对')
    check(() => assert.equal(summary.all.nonOfficial.tokens.miss, 1_000_000 * nonOfficialCalls), 'nonOfficial tokens 不对')
    check(() => assert.ok(Math.abs(summary.all.official.costPeak - officialCost) < 1e-4 && summary.all.official.costOffPeak === 0), 'all.official 高峰/空闲拆分不对')
    check(() => assert.ok(Math.abs(summary.all.nonOfficial.costPeak - nonOfficialCost) < 1e-4 && summary.all.nonOfficial.costOffPeak === 0), 'all.nonOfficial 高峰/空闲拆分不对')
  }

  const day = Array.isArray(summary.days) ? summary.days.find((d) => d.date === '2026-12-24') : undefined
  check(() => assert.ok(day, 'days 里没有 2026-12-24'), '缺少 2026-12-24')
  if (day?.official && day?.nonOfficial) {
    check(() => assert.equal(day.official.calls, officialCalls), `day.official.calls=${day.official.calls}，期望 ${officialCalls}`)
    check(() => assert.equal(day.nonOfficial.calls, nonOfficialCalls), `day.nonOfficial.calls=${day.nonOfficial.calls}，期望 ${nonOfficialCalls}`)
    check(() => assert.ok(Math.abs(day.official.cost - officialCost) < 1e-4), `day.official.cost=${day.official.cost}，期望 ${officialCost}`)
    check(() => assert.ok(Math.abs(day.nonOfficial.cost - nonOfficialCost) < 1e-4), `day.nonOfficial.cost=${day.nonOfficial.cost}，期望 ${nonOfficialCost}`)
  } else {
    failures += 1
    console.error('FAIL: day 缺少 official/nonOfficial 桶')
  }

  const rows = Array.isArray(summary.models) ? summary.models : []
  for (const [name, provider, model, sourceProvider, sourceModel, bucket, priced, cost] of CASES) {
    const actualProvider = sourceProvider ?? provider
    const actualModel = sourceModel ?? model
    const row = rows.find((r) => r.provider === actualProvider && r.model === actualModel)
    check(() => assert.ok(row, `${name}: models 里找不到 ${actualProvider}/${actualModel}`), `${name} 缺失`)
    if (!row) continue
    check(() => assert.equal(row.official, bucket === 'official'), `${name}: ${actualProvider} official=${row.official}，期望 ${bucket === 'official'}`)
    check(() => assert.equal(row.priced, priced), `${name}: ${actualModel} priced=${row.priced}，期望 ${priced}`)
    check(() => assert.ok(Math.abs(row.cost - cost) < 1e-4), `${name}: ${actualModel} cost=${row.cost}，期望 ${cost}`)
    check(() => assert.ok(Math.abs(row.costPeak - cost) < 1e-4 && row.costOffPeak === 0), `${name}: ${actualModel} 高峰/空闲 costPeak=${row.costPeak} / ${row.costOffPeak}`)
    check(() => assert.equal(row.calls, 1), `${name}: ${actualModel} calls=${row.calls}，期望 1`)
    console.log(`${bucket.padEnd(11)} ${String(actualProvider).padEnd(20)} ${actualModel.padEnd(32)} priced=${row.priced} cost=${row.cost.toFixed(4)}`)
  }

  console.log(`\n官方 ${officialCalls} 次 ¥${officialCost.toFixed(4)} ｜ 非官方 ${nonOfficialCalls} 次 ¥${nonOfficialCost.toFixed(4)} ｜ 合计 ¥${(officialCost + nonOfficialCost).toFixed(4)}`)
  check(() => assert.equal(summary.scan.lastError, null), `扫描出错：${summary.scan.lastError}`)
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
console.log('\nOK：官方与非官方按 provider 正确分桶，金额与调用数互不混算')
process.exit(0)
