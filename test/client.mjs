/**
 * dsh-daily-cost 浏览器半边自检：
 *
 * 1. 在假 `window.__ModuleLoader__` 里执行 client.js，取出模块工厂；
 * 2. 用真 React（createElement）+ 假 hooks（把 useState 的初值换成我们给的状态）
 *    调 `apply()` 拿到注册进 dock 槽位的组件；
 * 3. 用真 react-dom/server 渲染成 HTML，检查两种语言、有无数据、出错、以及
 *    portal 出口（DSH 0.2.2 标题栏 overflow:clip 后浮层必须挂到 body）等情形下
 *    都能渲染出预期内容且不抛异常。
 *
 *   node test/client.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const APP_NODE_MODULES = process.env.DSH_APP_MODULES ?? 'E:\\xiazai\\ykdsh\\DSH Desktop Plus\\resources\\app\\node_modules'
const requireFromApp = createRequire(path.join(APP_NODE_MODULES, 'index.cjs'))
const realReact = requireFromApp('react')
const { renderToStaticMarkup } = requireFromApp('react-dom/server')

const source = fs.readFileSync(path.join(import.meta.dirname, '..', 'client.js'), 'utf8')
/** 包名 = 客户端工厂 id（两者必须一致，否则 dsh-client-modules 拒绝加载）。 */
const PACKAGE_NAME = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf8')).name

let failures = 0
const fail = (message) => {
  failures += 1
  console.error(`FAIL: ${message}`)
}
const ok = (condition, message) => {
  if (!condition) fail(message)
}

/** 用给定状态渲染一次，返回 HTML 与抛出的异常。 */
function render(states, options = {}) {
  const captured = []
  const windowStub = { __ModuleLoader__: { load: (entry) => captured.push(entry) } }
  // eslint-disable-next-line no-new-func
  new Function('window', 'document', 'navigator', 'MutationObserver', source)(
    windowStub,
    { documentElement: { lang: states.lang }, visibilityState: 'visible' },
    { language: states.lang },
    class {
      observe() {}
      disconnect() {}
    },
  )
  if (captured.length !== 1) throw new Error('client.js 没有注册模块')
  const entry = captured[0]
  if (entry.id !== PACKAGE_NAME) throw new Error(`模块 id 不是包名：${entry.id} != ${PACKAGE_NAME}`)

  const queue = [...states.values]
  let index = 0
  const fakeReact = {
    ...realReact,
    useState: () => {
      const value = queue[index] ?? null
      index += 1
      return [value, () => {}]
    },
    useEffect: () => {},
    useCallback: (fn) => fn,
  }
  /** 假 react-dom：portal 在 SSR 里不存在，这里换成一个可断言的 div。 */
  const fakeReactDOM = {
    createPortal: (node, container, key) => realReact.createElement('div', { 'data-testid': 'portal-root', key }, node),
  }

  const exports = entry.factory((name) => {
    if (name === 'react') return fakeReact
    if (name === 'react-dom' && options.portal === true) return fakeReactDOM
    throw new Error(`client.js 依赖了未声明的模块：${name}`)
  })
  if (typeof exports.apply !== 'function') throw new Error('模块没有导出 apply')
  if (!Array.isArray(exports.inject) || !exports.inject.includes('slots')) throw new Error('inject 没有声明 slots')

  let Component = null
  let injected = null
  const ctx = {
    effect: (fn) => fn(),
    slots: {
      inject: (name, callback) => {
        injected = name
        return callback()
      },
      register: (options, component) => {
        ok(options.name === 'conversation.session.header.actions', `注册到了错误的槽位：${options.name}`)
        ok(options.id === 'daily-cost', `槽位条目 id 不对：${options.id}`)
        Component = component
      },
    },
  }
  exports.apply(ctx)
  ok(injected === 'conversation.session.header.actions', `inject 的槽位不对：${injected}`)
  if (Component === null) throw new Error('没有注册组件')

  return renderToStaticMarkup(realReact.createElement(Component))
}

// --- 样例数据（形状与宿主半边 buildSummary 的输出一致） --------------------

const SAMPLE = {
  ok: true,
  currency: 'CNY',
  generatedAt: Date.UTC(2026, 9, 10, 3, 30, 0),
  prices: { 'deepseek-flash': { cacheHit: 0.04, cacheMiss: 2, output: 8 } },
  today: {
    date: '2026-10-10',
    calls: 846,
    tokens: { miss: 2574843, hit: 288974720, out: 825872, write: 0 },
    cost: 11.6578,
    costPeak: 7.0,
    costOffPeak: 4.6578,
    official: {
      calls: 700,
      tokens: { miss: 2000000, hit: 240000000, out: 700000, write: 0 },
      cost: 8.5,
      costPeak: 6.0,
      costOffPeak: 2.5,
    },
    nonOfficial: {
      calls: 146,
      tokens: { miss: 574843, hit: 48974720, out: 125872, write: 0 },
      cost: 3.1578,
      costPeak: 1.0,
      costOffPeak: 2.1578,
    },
    models: [],
  },
  days: [
    { date: '2026-10-10', cost: 11.6578, costPeak: 7.0, costOffPeak: 4.6578, calls: 846, tokens: { miss: 2574843, hit: 288974720, out: 825872 }, official: { calls: 700, cost: 8.5, costPeak: 6.0, costOffPeak: 2.5 }, nonOfficial: { calls: 146, cost: 3.1578, costPeak: 1.0, costOffPeak: 2.1578 }, models: [] },
    { date: '2026-10-09', cost: 83.8174, costPeak: 70.3268, costOffPeak: 13.4906, calls: 2991, tokens: { miss: 11033325, hit: 1383392128, out: 2488222 }, official: { calls: 2500, cost: 70.0, costPeak: 60.0, costOffPeak: 10.0 }, nonOfficial: { calls: 491, cost: 13.8174, costPeak: 10.3268, costOffPeak: 3.4906 }, models: [] },
    { date: '2026-10-08', cost: 49.1083, costPeak: 42.2487, costOffPeak: 6.8596, calls: 1863, tokens: { miss: 5662159, hit: 803564160, out: 1562629 }, official: { calls: 1600, cost: 40.0, costPeak: 36.0, costOffPeak: 4.0 }, nonOfficial: { calls: 263, cost: 9.1083, costPeak: 6.2487, costOffPeak: 2.8596 }, models: [] },
  ],
  models: [
    { model: 'deepseek-flash', provider: 'deepseek-official', official: true, calls: 6644, cost: 171.1539, costPeak: 120.0, costOffPeak: 51.1539, tokens: { miss: 23396099, hit: 2604786560, out: 6444660 }, priced: true },
    { model: 'some-unpriced-model', provider: 'news', official: false, calls: 3, cost: 0, costPeak: 0, costOffPeak: 0, tokens: { miss: 100, hit: 0, out: 10 }, priced: false },
  ],
}

// --- 用例 -------------------------------------------------------------------

console.log('--- 情形 1：中文 + 已展开 + 有数据 ---')
{
  const html = render({ lang: 'zh-CN', values: ['zh', SAMPLE, null, true, false] })
  ok(html.includes('今日'), '缺少「今日」')
  ok(html.includes('¥11.66'), '没有显示今日金额')
  ok(html.includes('10-09'), '缺少逐日行')
  ok(html.includes('deepseek-flash'), '缺少模型行')
  ok(html.includes('未定价'), '未定价模型没有标注')
  ok(html.includes('官方 API'), '缺少官方 API 拆分')
  ok(html.includes('非官方'), '缺少非官方拆分')
  ok(html.includes('¥8.50'), '没有显示官方花费')
  ok(html.includes('¥3.16'), '没有显示非官方花费')
  ok(html.includes('deepseek-official'), '模型行没有标注官方 provider')
  ok(html.includes('news'), '模型行没有标注非官方 provider')
  ok(html.includes('估算'), '缺少非官方估算说明')
  ok(html.includes('点击某天展开明细'), '近 7 天缺少点击展开提示')
  ok(html.includes('深色 = 高峰'), '近 7 天缺少高峰/空闲图例')
  ok((html.match(/data-source="official"/g) ?? []).length === 3, '官方条没有按天分开显示')
  ok((html.match(/data-source="nonOfficial"/g) ?? []).length === 3, '非官方条没有按天分开显示')
  ok((html.match(/<details/g) ?? []).length === 3, '每日明细没有做成可点击展开')
  ok(html.includes('<summary'), '每日明细缺少 summary 点击区域')
  ok(html.includes('调用 700 · 高峰 ¥6.00 · 空闲 ¥2.50'), '点击展开明细里缺少官方高峰/空闲')
  ok(html.includes('调用 146 · 高峰 ¥1.00 · 空闲 ¥2.16'), '点击展开明细里缺少非官方高峰/空闲')
  ok(html.includes('高峰 ¥6.00 · 空闲 ¥2.50'), '官方卡片缺少高峰/空闲计费')
  ok(html.includes('高峰 ¥1.00 · 空闲 ¥2.16'), '非官方卡片缺少高峰/空闲计费')
  ok(html.includes('高峰 ¥7.00 / 空闲 ¥4.66'), '逐日 tooltip 缺少高峰/空闲计费')
  ok(html.includes('高峰 ¥120.0 / 空闲 ¥51.15'), '模型费用缺少高峰/空闲 tooltip')
  ok(html.includes('缓存命中率'), '缺少缓存命中率')
  ok(html.includes('99.1%'), '缓存命中率数值不对')
  ok(html.includes('09:00-12:00'), '缺少时段规则说明')
  console.log(html.slice(0, 260).replace(/\s+/g, ' '))
}

console.log('\n--- 情形 2：英文 + 收起（只有胶囊） ---')
{
  const html = render({ lang: 'en-US', values: ['en', SAMPLE, null, false, false] })
  ok(html.includes('Today'), '缺少 Today')
  ok(html.includes('¥11.66'), '没有显示今日金额')
  ok(!html.includes('Last 7 days'), '收起时不应渲染面板')
  console.log(html.replace(/\s+/g, ' '))
}

console.log('\n--- 情形 3：宿主还没就绪（data=null，无错误） ---')
{
  const html = render({ lang: 'zh-CN', values: ['zh', null, null, false, true] })
  ok(html.includes('¥0.00'), '缺少兜底金额')
  console.log(html.replace(/\s+/g, ' '))
}

console.log('\n--- 情形 4：出错 + 展开 ---')
{
  const html = render({ lang: 'zh-CN', values: ['zh', null, 'HTTP 401', true, false] })
  ok(html.includes('HTTP 401'), '没有把错误显示出来')
  ok(html.includes('读取失败'), '缺少错误标题')
  console.log(html.slice(0, 200).replace(/\s+/g, ' '))
}

console.log('\n--- 情形 5：空语言回退 ---')
{
  const html = render({ lang: '', values: ['zh', SAMPLE, null, false, false] })
  ok(html.length > 0, '空语言渲染失败')
}

console.log('\n--- 情形 6：portal 出口（DSH 0.2.2 标题栏 overflow:clip） ---')
{
  const html = render({ lang: 'zh-CN', values: ['zh', SAMPLE, null, true, false] }, { portal: true })
  ok(html.includes('data-testid="portal-root"'), '浮层没有走 portal 出口（仍留在会被裁剪的标题栏里）')
  ok(html.includes('position:fixed'), 'portal 浮层不是 fixed 定位，无法贴住胶囊')
  ok(html.includes('近 7 天'), 'portal 模式没有渲染面板内容')
  ok(html.includes('¥11.66'), 'portal 模式缺少今日金额')
  console.log(html.slice(0, 240).replace(/\s+/g, ' '))
}

console.log('\n--- 情形 7：旧版无拆分快照的兼容 ---')
{
  const legacy = {
    ...SAMPLE,
    today: { ...SAMPLE.today, official: undefined, nonOfficial: undefined },
    days: SAMPLE.days.map((day) => ({ ...day, official: undefined, nonOfficial: undefined })),
    models: SAMPLE.models.map((model) => ({ ...model, provider: undefined, official: undefined })),
  }
  const html = render({ lang: 'zh-CN', values: ['zh', legacy, null, true, false] })
  ok(html.includes('¥11.66'), '旧版快照缺少今日金额')
  ok(!html.includes('官方 API'), '旧版快照不应显示来源拆分')
  ok(html.includes('高峰 / 空闲'), '旧版快照缺少高峰/空闲图例')
  ok((html.match(/<details/g) ?? []).length === 3, '旧版快照的每日明细也应可点击展开')
}

if (failures === 0) console.log('\nOK：浏览器半边在 7 种情形下都正常渲染')
else console.error(`\n${failures} 项失败`)
process.exit(failures === 0 ? 0 : 1)
