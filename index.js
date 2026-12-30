// ═══════════════════════════════════════════════════════════════════
//  dsh-memo · 跨对话长期记忆（v0.3.3）
// ═══════════════════════════════════════════════════════════════════
//   §1  配置默认值与 Schema
//   §2  宿主服务桥接
//   §3  系统提示注入
//   §4  /memo 命令（整理 · on/off · 归纳 · 查）
//   §5  自动运行与 /api/dsh/memo 控制接口
//   §6  主流程 runNotebook（工具流水 → 记录 → 合并 → 并筐 → 拆筐 → 原子落盘）
//   §7  模型调用（路由钉死 · 超时 · 格式/抖动重试 · 余额熔断）
//   §8  文件与状态（记忆.md / 主题视图.md / 工具.md / 目录.md / 开关.md / .state.json）
//   §10 跨对话归纳与 /memo 查
// ═══════════════════════════════════════════════════════════════════

import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'          // 0.2.3：归纳段缓存的内容 hash
import { pickRelated, nameSim, prefilterTopicNames, contentBasis, parseTime } from './retrieval.js'

// 配置 schema：宿主据此校验，设置页据此知道有哪些字段。
// 多级动态定位 @deepseek-ai/schemastery：
//   1) 优先从当前运行的 DSH 宿主入口（npx / 全局 npm / 桌面端）解析，永远与当前 DSH 同版本；
//   2) 其次从 DSH profile 目录解析；
//   3) 最后走插件自身标准包解析；全失败时明确打印警告，不再静默吞错。
async function loadSchemastery() {
  const errs = []
  const pickSchema = (mod) => {
    const s = mod?.default || mod?.Schema || mod
    return (s && typeof s.object === 'function' && typeof s.string === 'function') ? s : null
  }
  const tryFromAnchor = async (anchor, tag) => {
    if (!anchor) return null
    try {
      const req = createRequire(anchor)
      try {
        const pkgPath = req.resolve('@deepseek-ai/schemastery/package.json')
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
        const exp = pkg?.exports?.['.']
        const rel = (typeof exp === 'string' ? exp : (exp?.import || exp?.default)) || pkg?.module || pkg?.main
        if (rel) {
          const entry = path.resolve(path.dirname(pkgPath), rel)
          const mod = await import(pathToFileURL(entry).href)
          const s = pickSchema(mod)
          if (s) return { schema: s, source: tag }
        }
      } catch (e) {
        // 回退同 anchor 的 CJS 加载
        try {
          const s = pickSchema(req('@deepseek-ai/schemastery'))
          if (s) return { schema: s, source: tag }
        } catch (e2) {
          errs.push(`${tag}: ${e?.code || e?.message || e}`)
          return null
        }
        errs.push(`${tag}: ${e?.code || e?.message || e}`)
      }
    } catch (e) {
      errs.push(`${tag}: ${e?.code || e?.message || e}`)
    }
    return null
  }

  // ① 当前运行的 DSH 宿主锚点（CLI / npx / 桌面端 Electron）
  const hostAnchors = []
  if (process.argv?.[1]) {
    let entry = process.argv[1]
    try { entry = realpathSync(entry) } catch { /* ignore */ }
    hostAnchors.push(entry)
  }
  if (typeof process.resourcesPath === 'string' && process.resourcesPath) {
    hostAnchors.push(
      path.join(process.resourcesPath, 'app.asar', 'package.json'),
      path.join(process.resourcesPath, 'app', 'package.json'),
      path.join(process.resourcesPath, 'package.json'),
    )
  }
  if (process.execPath) hostAnchors.push(path.join(path.dirname(process.execPath), 'package.json'))
  for (const a of new Set(hostAnchors)) {
    const hit = await tryFromAnchor(a, 'host')
    if (hit) return hit
  }

  // ② 当前 DSH profile 目录锚点
  const homes = [process.env.DSH_HOME, path.join(os.homedir(), '.dsh')].filter(Boolean)
  const profileAnchors = []
  for (const h of new Set(homes)) {
    profileAnchors.push(
      path.join(h, 'profiles', 'web', 'package.json'),
      path.join(h, 'profiles', 'desktop', 'package.json'),
      path.join(h, 'package.json'),
    )
  }
  profileAnchors.push(path.join(process.cwd(), 'package.json'))
  for (const a of new Set(profileAnchors)) {
    const hit = await tryFromAnchor(a, 'profile')
    if (hit) return hit
  }

  // ③ 插件自身标准 ESM 解析
  try {
    const s = pickSchema(await import('@deepseek-ai/schemastery'))
    if (s) return { schema: s, source: 'local' }
  } catch (e) {
    errs.push(`local: ${e?.code || e?.message || e}`)
  }

  console.warn(`[dsh-memo] 未能加载 @deepseek-ai/schemastery（设置页将无法注册配置命名空间）: ${errs.slice(0, 3).join(' | ')}`)
  return { schema: null, source: 'missing' }
}

const { schema: Schema, source: SCHEMA_SOURCE } = await loadSchemastery()

// ── §1 配置默认值 ──────────────────────────────────────────────────
// 每一个都出现在 插件设置 里；改默认值只改这一处。
// 带「检索」字样的四个是本次新增，面板会编辑它们。

const FILE_NAME = '记忆.md'                 // 每个对话文件夹里的本文件名

// ══ 模型钉死（2026-11-28 用户明确要求）══════════════════════════════════
// 记忆整理永远用 deepseek-official / deepseek-flash（= DeepSeek V4.1 Flash）。
//
// 为什么要把这条写死：2026-11-28 线上 profile 的 memo 配置被重写丢了（provider/model 变空），
// 插件于是「跟随会话默认模型」，跟到了 gemini-3.6-flash —— 这台机器没有 VPN、连不上，
// 每次调用 5~13 毫秒就失败，报的是 openai SDK 的 TRANSPORT 文案「Connection error.」，
// 看着像网络波动，实际是路由错了；11-28 两轮整理因此全变成占位条目。
//
// 规矩：除非用户在对话里明确说「换模型」，否则
//   ① DEFAULTS 与 schema 的默认值就是这两个常量；
//   ② resolveRoute 的兜底也是它们 —— 绝不回落到 agentDefaultModel；
//   ③ 配置里显式填了别的模型照用（那是用户明说要换），但空值不会再被带走。
const PINNED_PROVIDER = 'deepseek-official'
const PINNED_MODEL = 'deepseek-flash'

const DEFAULTS = {
  // ·· 触发 ··
  dailyAt: '03:00',            // 每天这个点自动跑；DSH 关着就开机补跑
  catchUpDelayMs: 120000,     // 开机后等多久补跑（避开刚开的那条对话）
  priceInPerM: 0,             // 输入 token 单价（元/百万）；0 = 前端不算钱
  priceOutPerM: 0,            // 输出 token 单价（元/百万）；0 = 前端不算钱
  reportInChat: true,         // 整理完在聊天里发一条汇报卡片（false=只在浮层卡里显示）
  mergeReasoning: 'off',       // 合并/并筐/拆筐默认关闭思考（内置，最快）
  recordReasoning: '',         // 记录阶段默认跟随模型（不漏事）

  // ·· 模型 ··
  provider: '',               // 空 = 自动对齐（优先从用户已配模型里挑最优 Flash）
  model: '',
  recordModel: '',            // 记录阶段专用模型；空 = 同上
  mergeModel: '',             // 合并阶段专用模型；空 = 同上
  callTimeoutMs: 240000,      // 单次模型调用超时（毫秒）

  // ·· 规模保护 ··
  maxCharsPerEntry: 400,     // 单条正文截断（防止工具回话撑爆）
  maxChunkChars: 12000,      // 一次送模型的新增事件字数上限，超了切段
  maxCallsPerRun: 40,        // 一次自动跑最多调模型几次，防止跑飞
  assignBatch: 20,           // 合并一次最多问几条（多了输出会被截断）
  maxTopicEntries: 12,       // 单个主题超过就拆筐
  smallTopicMax: 2,          // 只有 ≤2 条的主题算「碎」，送去并筐
  smallMergeMax: 200,       // 并筐一次最多送几条（0.2.2：60 → 200，先把积压的碎主题排完）

  // ·· 工具调用流水（0.2.8 移植）··
  toolLog: 'all',              // all=把每次工具调用写进该本的 工具.md；off=不记（零成本）
  toolMaxChars: 200,           // 参数/结果各自截断到这个字数
  toolLedgerMaxLines: 2000,    // 流水行数上限，超过把最旧一半滚进 工具-归档.md（0=不滚）

  // ·· 检索（本次新增，面板可编辑）··
  // 契约定义在 retrieval.js 头部；面板写的是 .relational-pending.json。
  // ·· 跨对话归纳（0.2.3 新增，面板暂不管，改参数走 cordis.patch） ··
  // 归纳层：memory\归纳\，纯派生视图，可随时全量重建；本体（各本子）不可变
  distillEvery: 'auto',        // auto=跟每日自动跑 / boot=只开机刷 / manual=只 /memo 归纳
  distillMaxConfirm: 0,        // 0.2.5 默认关：不再花钱确认跨本主题（代码保留，面板调大即开）
  distillMaxSummary: 0,        // 0.2.5 默认关：不写「## 归纳」段（代码保留，面板调大即开）
  distillCandidateTop: 80,    // 归纳候选池：按「跨几本×3+总条数」加权取前 N（封顶防 O(n²)）
  distillMinScore: 0.15,       // 候选对的最低相关度（rel 分），低于它不进确认队列

  // ·· JEV 本地判官（0.3.4 移植自 0.3.0）··
  // 把「判断类」的大模型调用（归纳异名确认）换成 AutoTrust/JEV 本地决策模型：
  // jev-judge/jev_judge.py 起的 OpenAI 兼容小服务（4-bit 9B，一次 prefill 出校准概率）。
  // 生成类调用（记录条目、并筐起新名、归纳段、改写）保留 LLM——JEV 出的是
  // 概率不是文本，只配「判断」。保守口径：JEV 拿不准 → 回退大模型，行为退化同 0.3.3。
  judgeMode: 'llm',            // llm=全走大模型（默认，行为同 0.3.3）/ jev=判断先走 JEV / off=全关（只做纯本地同名归堆）
  jevEndpoint: 'http://127.0.0.1:8642',   // jev_judge.py 的 /decide 地址；没起时该批自动回退大模型
  jevMinProb: 0.6,            // JEV 判「是」的概率 ≥ 它才算敢判；低于它 → 该对回退大模型
  jevTimeoutMs: 60000,       // JEV 单题超时（本地 4-bit 9B 一次判定 ~几秒到几十秒，60s 很宽）

  relational: {
    algorithm: 'hybrid',       // hybrid（默认）/ classic（旧滑窗）/ recency（只看新鲜度）
    alpha: 0.95,               // 混合权重：α·内容分 + (1-α)·新鲜度分（首轮评测：α 必须接近 1 才有内容话语权）
    halfLifeDays: 30,          // 新鲜度半衰期（天）：30 天前的条目新鲜度折半
    relatedTopics: 8,          // 合并时最多带几个命中主题进模型
    relatedOldMax: 60,        // 旧条目最多带多少条
    minWeight: 0.05,           // 低于这个得分（0~1）的旧条目不带
    topicTopK: 4,              // 主题分 = 合格条目前 K 条 W 均值（0.2.1）
    carryTopN: 12,             // 每主题最多带 W 前几条（0.2.1）
    carryRecentN: 3,          // 每主题无条件带最近几条（0.2.1，改口检测）
    neighborK: 4,              // 邻域扩张：带出时同主题时间相邻 ±N 条也带上（改口成对；0=关）
    crossCarryMax: 0,        // 0.2.5 默认关：合并时不带其他本同主题的只读参考（代码保留，面板调大即开）
  },
}

// 检索参数的合法范围 —— 面板提交的值会被夹进这个范围。
// 为什么夹：前端可以改源码，但后端是唯一的信任方，参数越界会直接打乱
// 合并行为（比如 alpha=2、半衰期=0）。这是前后端对齐的第二根线。
// ── 配置 schema：字段与 DEFAULTS 一一对应 ─────────────────────────────
// 全部标 volatile：设置页改完是原地更新、立即生效（不用重载插件）。
export const Config = Schema ? Schema.object({
  dailyAt: Schema.string().default('03:00').description('每天几点自动跑（HH:MM）').volatile(),
  catchUpDelayMs: Schema.number().min(0).default(120000).description('开机后等多久补跑（毫秒）').volatile(),
  priceInPerM: Schema.number().min(0).default(0).description('输入 token 单价（元/百万），前端估算花费用；0=不算钱').volatile(),
  priceOutPerM: Schema.number().min(0).default(0).description('输出 token 单价（元/百万），前端估算花费用；0=不算钱').volatile(),
  reportInChat: Schema.boolean().default(true).description('整理完是否在聊天里发一条汇报（false=只在浮层卡显示）').volatile(),
  mergeReasoning: Schema.string().default('off').description('合并阶段思考档位：off（默认，最快）/ low / high / max / 空=跟随默认').volatile(),
  recordReasoning: Schema.string().default('').description('记录阶段思考档位：空=跟随模型默认（推荐）/ off').volatile(),
  provider: Schema.string().default('').description('模型 provider；空 = 自动对齐').volatile(),
  model: Schema.string().default('').description('模型；空 = 自动对齐推荐 Flash').volatile(),
  recordModel: Schema.string().default('').description('记录阶段专用模型；空 = 同上').volatile(),
  mergeModel: Schema.string().default('').description('合并阶段专用模型；空 = 同上').volatile(),
  callTimeoutMs: Schema.number().min(1000).default(240000).description('单次调用超时（毫秒）').volatile(),
  maxCharsPerEntry: Schema.number().min(50).default(400).description('单条正文截断字数').volatile(),
  maxChunkChars: Schema.number().min(1000).default(12000).description('一次送模型的新增事件上限').volatile(),
  maxCallsPerRun: Schema.number().min(1).default(40).description('自动跑一轮最多调几次模型').volatile(),
  assignBatch: Schema.number().min(1).default(20).description('合并一次最多问几条').volatile(),
  maxTopicEntries: Schema.number().min(2).default(12).description('主题超过几条就拆筐').volatile(),
  smallTopicMax: Schema.number().min(1).default(2).description('≤几条的主题算碎、送去并筐').volatile(),
  smallMergeMax: Schema.number().min(2).max(500).default(200).description('并筐一次最多送几条（积压多时调大）').volatile(),
  toolLog: Schema.string().default('all').description('工具调用流水：all=记到每本 工具.md / off=不记').volatile(),
  toolMaxChars: Schema.number().min(40).max(2000).default(200).description('工具参数/结果各自截断字数').volatile(),
  toolLedgerMaxLines: Schema.number().min(0).max(20000).default(2000).description('工具.md 流水行数上限（超出滚动归档）').volatile(),
  distillEvery: Schema.union(['auto', 'boot', 'manual']).default('auto')
    .description('跨对话归纳节奏：auto=每日自动跑后 / boot=开机 / manual=只 /memo 归纳').volatile(),
  distillMaxConfirm: Schema.number().min(0).max(10).default(0)
    .description('每轮归纳最多花几次模型调用确认「疑似同主题」（0=不确认，只同名归堆）').volatile(),
  distillMaxSummary: Schema.number().min(0).max(10).default(0)
    .description('每轮归纳最多更新几个「归纳段」（模型成本上限）').volatile(),
  distillCandidateTop: Schema.number().min(10).max(300).default(80)
    .description('归纳候选池：跨本主题按「跨几本×3+总条数」加权取前 N 个参与异名确认（封顶防 O(n²)）').volatile(),
  distillMinScore: Schema.number().min(0).max(1).default(0.15)
    .description('候选对的最低主题名相关度（nameSim），低于它不进确认队列').volatile(),
  // ·· JEV 本地判官（0.3.4 移植自 0.3.0）：判断类调用走本地决策模型，生成类照走 LLM ··
  judgeMode: Schema.union(['llm', 'jev', 'off']).default('llm')
    .description('判断类调用（归纳异名确认）的判定器：llm=全走大模型（默认，同 0.3.3）/ jev=先走本地 JEV、拿不准回退大模型 / off=全关（只做纯本地同名归堆）').volatile(),
  jevEndpoint: Schema.string().default('http://127.0.0.1:8642')
    .description('JEV 判官服务地址（jev-judge/jev_judge.py 起的 /decide 接口；服务没起时该批自动回退大模型）').volatile(),
  jevMinProb: Schema.number().min(0.5).max(0.99).default(0.6)
    .description('JEV 判「是」的概率门槛：低于它视为拿不准，这对回退大模型（保守口径：拿不准一律不并）').volatile(),
  jevTimeoutMs: Schema.number().min(1000).max(600000).default(60000)
    .description('JEV 单题超时（本地 4-bit 9B 一次判定 ~几秒到几十秒，默认 60s 很宽）').volatile(),
  relational: Schema.object({
    algorithm: Schema.union(['hybrid', 'classic', 'recency']).default('hybrid')
      .description('hybrid 混合检索 / classic 旧滑窗 / recency 纯时间').volatile(),
    alpha: Schema.number().min(0).max(1).default(0.95)
      .description('内容权重 α；0 = 只看时间，1 = 只看内容').volatile(),
    halfLifeDays: Schema.number().min(1).max(365).default(30)
      .description('新鲜度半衰期（天）').volatile(),
    relatedTopics: Schema.number().min(1).max(20).default(8)
      .description('合并时最多带几个命中主题进模型').volatile(),
    relatedOldMax: Schema.number().min(10).max(1000).default(60)
      .description('旧条目最多带几条').volatile(),
    minWeight: Schema.number().min(0).max(0.9).default(0.05)
      .description('低于这个得分的旧条目不带').volatile(),
    topicTopK: Schema.number().min(1).max(10).default(4)
      .description('主题分 = 该主题合格条目前 K 条 W 的均值（0.2.1：不再求和，防大主题靠条数霸占名额）').volatile(),
    carryTopN: Schema.number().min(1).max(50).default(12)
      .description('每个选中主题最多带 W 前几条（0.2.1：不再整主题全带走，控制带进模型的噪声量）').volatile(),
    carryRecentN: Schema.number().min(0).max(10).default(3)
      .description('每个选中主题无条件带最近几条（改口检测要「旧说法和最新说法同时在场」）').volatile(),
    neighborK: Schema.number().min(0).max(10).default(4)
      .description('邻域扩张：同主题时间相邻的 ±N 条也带上，让改口成对（0=关）').volatile(),
    crossCarryMax: Schema.number().min(0).max(200).default(0)
      .description('跨本参考区（0.2.3）：合并时其他对话本子里同主题的旧条目最多带几条，只给模型看、只读不改（0=关）').volatile(),
  }).default({}).description('合并阶段挑旧条目的检索参数'),
}) : undefined

const RELATIONAL_BOUNDS = {
  alpha: [0, 1],
  halfLifeDays: [1, 365],
  relatedTopics: [1, 20],
  relatedOldMax: [10, 1000],
  minWeight: [0, 0.9],
  topicTopK: [1, 10],
  carryTopN: [1, 50],
  carryRecentN: [0, 10],
  neighborK: [0, 10],
  crossCarryMax: [0, 200],
  algorithm: ['hybrid', 'classic', 'recency'],   // 枚举，不是范围
}

function clampRelationalValue(key, value) {
  const bound = RELATIONAL_BOUNDS[key]
  if (!bound) return { ok: true, value }
  if (typeof bound[0] === 'string') {
    const s = String(value || '')
    return bound.includes(s) ? { ok: true, value: s } : { ok: false, error: `relational.${key} 只允许 ${bound.join('/')}` }
  }
  const n = Number(value)
  if (!Number.isFinite(n)) return { ok: false, error: `relational.${key} 必须是数字` }
  return { ok: true, value: Math.max(bound[0], Math.min(bound[1], n)) }
}

// ── §2 宿主服务桥接 ────────────────────────────────────────────────
// 零顶层强依赖（inject = []）：由内部各模块通过 ctx.inject 按需独立挂载，
// 避免宿主大版本升级改名/延迟任意单个服务就把整只插件挡在 apply() 门外。
export const inject = []

export function apply(ctx, rawConfig = {}) {
  // 注意：Cordis 4.x 中未声明 inject 时直接读 `ctx.xxx` 属性会抛 `cannot get property "xxx" without inject`，
  // 必须优先走 `ctx.get('xxx')`（无 inject 也不抛错），仅在无 ctx.get 的离线测试 mock 上才回退直接读属性。
  const getSvc = (c, name) => {
    if (typeof c?.get === 'function') {
      const v = c.get(name)
      if (v !== undefined && v !== null) return v
    }
    try { return c?.[name] } catch { return undefined }
  }
  const getLlm = (c = ctx) => getSvc(c, 'llm')
  const getSessionQuery = (c = ctx) => getSvc(c, 'sessionQuery')
  const onService = (name, fn) => {
    if (typeof ctx.inject === 'function') {
      ctx.inject([name], (subCtx) => fn(subCtx, getSvc(subCtx, name)))
    } else {
      const svc = getSvc(ctx, name)
      if (svc) fn(ctx, svc)
    }
  }
  // volatile 字段在宿主那里是 { get() } 包装的引用（为了能原地更新）。
  // 统一解包；配置用 getter 现读，设置页改完立刻生效。
  const unwrap = (v) => {
    if (v === null || typeof v !== 'object') return v
    if (typeof v.get === 'function' && Object.keys(v).length === 1) {
      try { return unwrap(v.get()) } catch { return undefined }
    }
    if (Array.isArray(v)) return v.map(unwrap)
    const out = {}
    for (const [k, val] of Object.entries(v)) out[k] = unwrap(val)
    return out
  }
  const config = {}
  for (const key of new Set([...Object.keys(DEFAULTS), ...Object.keys(rawConfig || {})])) {
    Object.defineProperty(config, key, {
      enumerable: true,
      get() {
        const value = unwrap(rawConfig ? rawConfig[key] : undefined)
        if (key === 'relational') return value || {}
        return value === undefined ? DEFAULTS[key] : value
      },
    })
  }
  const relParamsOf = (cfg) => ({ ...DEFAULTS.relational, ...((cfg || config).relational || {}) })

  // 绝不直接访问 ctx.setTimeout（Cordis 4.x 未 inject timer 时读属性会直接抛错），
  // 统一走 ctx.get('std:timer') / ctx.get('timer') 或回退 Node 原生 globalThis.setTimeout。
  const defer = (fn, ms) => {
    const tSvc = getSvc(ctx, 'std:timer') || getSvc(ctx, 'timer')
    if (typeof tSvc?.setTimeout === 'function') return tSvc.setTimeout(fn, ms)
    const t = globalThis.setTimeout(fn, ms)
    return () => globalThis.clearTimeout(t)
  }

  // 插件代码所在目录（面板 HTML 在包里）
  const HERE = path.dirname(fileURLToPath(import.meta.url))

  // 进程内状态（重启即丢；磁盘真值全在 .state.json）
  let disposed = false
  try { ctx.effect(() => () => { disposed = true }) } catch { /* ignore */ }
  const runtime = {
    running: null,      // 正在跑的任务句柄
    lastAutoRun: null,
    lastAutoBatch: null, // 最近一次自动整理的全部对话结果（供前端书页翻页气泡展示）
    lastError: null,
    knownDirs: [],      // 有 memory/ 的目录，系统提示用
    promptIndex: '',    // 缓存的极简目录速览（每本一行，~250 token，避免每轮重读磁盘）
    phase: '',          // 当前阶段（recording / merging / bucketing / splitting / saving）
    phaseSince: 0,      // 这个阶段从什么时候开始
  }
  let readCount = 0      // 这次跑了读了几场日志（写进诊断）
  let lastRunDir = ''    // 最近一次写过状态的 memory/（面板/设置页用它定位；
                         // 面板没有「当前对话」概念，只能跟最近的一份走）

  // 本场的 memory/：跟着对话的 cwd 落（跟 0.1.0 一致，各工作区各一份）
  const dirOf = (header) => path.join(header.cwd, 'memory')

  // ══ §3 系统提示注入（轻改：注入极简目录速览 + 明确引用示例） ══════════
  // 只在 memory/目录.md 存在时注入；把各本「一句话 + 前 5 核心主题」直接塞进系统提示
  // （约 250~400 token），让模型聊到沾边话题就能主动翻对应 主题视图.md，不必等用户点名。
  function buildCompactPromptIndex(dirs) {
    const items = []
    const seen = new Set()
    for (const dir of dirs || []) {
      try {
        const stPath = path.join(dir, '.state.json')
        const idxPath = path.join(dir, '目录.md')
        const st = existsSync(stPath) ? JSON.parse(readFileSync(stPath, 'utf8').replace(/^\uFEFF/, '')) : null
        // 从 目录.md 提取每本的「主要」前 5 主题（避免重复扫几 MB 的 记忆.md）
        const topicsByFolder = new Map()
        if (existsSync(idxPath)) {
          let curFolder = ''
          for (const raw of readFileSync(idxPath, 'utf8').split('\n')) {
            const mHead = raw.match(/^- \*\*(.+?)\*\*\s*·/)
            if (mHead) { curFolder = mHead[1].trim(); continue }
            const mTop = raw.match(/^\s+主要：(.+)$/)
            if (mTop && curFolder) topicsByFolder.set(curFolder, mTop[1].replace(/（共 \d+ 个）$/, '').trim())
          }
        }
        for (const [sid, e] of Object.entries(st?.notebooks || {})) {
          if (!e?.folder || e.hidden === true || seen.has(sid)) continue
          seen.add(sid)
          const cnt = countEntriesFast(path.join(dir, e.folder, '记忆.md'))
          const what = String(e.profile?.what || '').replace(/\s+/g, ' ').trim().slice(0, 56)
          const tops = topicsByFolder.get(e.folder) || ''
          const meta = []
          if (what) meta.push(what)
          if (tops) meta.push(`主题：${tops}`)
          const cntTag = cnt != null ? `（${cnt}条）` : ''
          items.push({
            updatedAt: e.updatedAt || '',
            line: `- **${e.folder}**${cntTag}${meta.length ? `：${meta.join('｜')}` : ''}`,
          })
        }
      } catch { /* ignore */ }
    }
    items.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
    return items.slice(0, 12).map((x) => x.line).join('\n')
  }

  function refreshPromptIndexSync() {
    runtime.promptIndex = buildCompactPromptIndex(runtime.knownDirs)
  }

  onService('systemPrompt', (subCtx, sp) => {
    subCtx.effect(() =>
      sp.section({
        name: 'memo-long-term',
        order: 820,
        text: () => {
          if (!runtime.knownDirs.length) return ''
          if (!runtime.promptIndex) refreshPromptIndexSync()
          const lines = [
            '## 长期记忆（memory/）',
            '',
            '工作区 `memory/` 存有跨对话长期记忆（一场对话一本）。聊到下方任一本子涉及的旧话题、约定或背景时，**主动去读对应本子的 `主题视图.md`**（同主题已聚块，不要整本通读 `记忆.md`；查工具历史读 `工具.md` 或打 `/memo 查 <词>`；它不是代码权威来源）：',
          ]
          if (runtime.promptIndex) lines.push('', runtime.promptIndex)
          lines.push(
            '',
            '**引用出处格式（读过 memory 作答时必须附带）**：只要某句话依据了 `memory/` 里的记录，在句尾紧跟 `[引:对话名｜主题名]`（未依据 memory 时不要标），用户可在右下角悬浮球「定位原话」一键展开原始聊天。',
          )
          return lines.join('\n')
        },
      }),
    )
  })

  // ══ §4 /memo 命令 ═══════════════════════════════════════════════
  // 只有 /memo 一个命令，on/off/mode/settings 全是它的参数。
  // （三个同前缀命令会让输入框把 /memo 补全成 /memo-off，踩过坑。）
  onService('commands', (subCtx, cmds) => {
    subCtx.effect(() =>
      cmds.register({
      name: 'memo',
      description: '整理这场对话；on/off 管自动；归纳 跨对话主题归纳；查 跨对话查全某主题',
      input: { hint: '（不加=整理 · on/off=自动 · 归纳=跨对话归纳 · 查 <主题>=跨对话查全）' },
      handler: async (invocation) => {
        const rawArg = (invocation.rawInput || '').trim()
        const arg = rawArg.toLowerCase()
        const currentId = invocation.agent?.id

        if (arg === 'off') {
          const header = ctx.get('sessions')?.get(currentId)?.header
          if (!header) return err('拿不到这场对话的信息')
          if (!header.cwd) return err('当前对话未绑定工作区，请先在 DSH 左侧指定一个工作文件夹')
          const dir = dirOf(header)
          const state = await loadState(dir)
          const entry = state.notebooks[currentId]
          if (!entry?.folder) return err('这一场还没有本子，本来就不在自动记忆里')
          entry.auto = false
          await saveState(dir, state)
          await updateIndex(dir, state)
          return ok(`已撤出自动记忆：《${entry.folder}》保留着，不再自动更新；/memo 仍可整理`)
        }

        if (arg === 'on') {
          if (runtime.running) return ok('正在整理，稍等再打')
          const header = ctx.get('sessions')?.get(currentId)?.header
          if (header && !header.cwd) return err('当前对话未绑定工作区，请先在 DSH 左侧指定一个工作文件夹')
          const started = await startCurrent(ctx, config, currentId, { auto: true })
          if (!started) return err('拿不到这场对话的信息')
          return ok('已纳入自动记忆：现在整理一次，以后每天自动续写这一场')
        }

        if (arg === '归纳') {
          if (runtime.running) return ok('正在整理，归纳稍后再打')
          const r = await runDistill(ctx, config, { manual: true })
          return r.ok ? ok(r.msg) : err(r.msg)
        }

        // 0.2.3 内部修「查不全」：/memo 查 <主题>——跨全部工作区把该主题的条目
        // 查全（含 归纳\.index.json 里已确认的别名），报总量、列分布、尽量列全。
        // 纯本地 0 模型，所以回答里可以安全引用。
        if (rawArg.startsWith('查')) {
          const q = rawArg.slice(1).trim()
          if (!q) return err('用法：/memo 查 <主题名>')
          return ok(await memoQuery(q))
        }

        if (arg && arg !== 'run') return err(`不认识的参数「${arg}」。用 /memo、/memo on、/memo off、/memo 归纳、/memo 查 <主题>`)

        // 裸 /memo：整理当前这一场
        if (runtime.running) {
          const { current, sid: runningSid, trigger } = runtime.running
          if (runningSid && runningSid === currentId) {
            return ok(`这一场正在整理${current ? `（${current}）` : ''}，稍等再打一次看结果`)
          }
          const src = trigger === 'auto' ? '后台自动整理' : '另一场整理'
          return ok(`${src}正在跑${current ? `（${current}）` : ''}，稍等它结束后再打 /memo`)
        }
        const curHeader = ctx.get('sessions')?.get(currentId)?.header
        if (curHeader && !curHeader.cwd) return err('当前对话未绑定工作区，请先在 DSH 左侧指定一个工作文件夹')
        const started = await startCurrent(ctx, config, currentId)
        if (!started) return err('拿不到这场对话的信息')
        return ok('开始整理这一场对话，进度见右下角气泡')
      },
    }),
    )
  })

  // ══ §5 自动运行 ═════════════════════════════════════════════════
  let dailyCancel = null
  ctx.effect(() => () => { if (dailyCancel) { dailyCancel(); dailyCancel = null } })
  resolveWorkspaces(ctx).then(() => refreshPromptIndexSync()).catch(() => {})   // 启动立刻初始化极简目录，消除 4 秒冷启动空窗
  scheduleDaily()          // 每天定时
  catchUpOnBoot()         // 开机补跑
  refreshViewsOnBoot()    // 开机 4 秒后刷一遍视图（不发模型）
  defer(() => checkConfigIntegrity(ctx, config).then((r) => {
    if (r.restored?.length) {
      runtime.lastError = `配置被重置过，已写回默认值：${r.restored.join(', ')}`
      console.warn('[memo] 配置自检写回了：' + r.restored.join(', '))
    }
  }).catch(() => {}), 9000)   // 配置自检（9 秒后，避开启动瞬间）
  mountControlApi()       // 「记忆」设置栏用的小接口

  function scheduleDaily() {
    if (disposed) return
    if (dailyCancel) { dailyCancel(); dailyCancel = null }
    const [hh, mm] = (config.dailyAt || '03:00').split(':').map((n) => parseInt(n, 10) || 0)
    const now = new Date()
    const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mm, 0, 0)
    if (next <= now) next.setDate(next.getDate() + 1)
    const delay = next.getTime() - now.getTime()
    dailyCancel = defer(() => {
      dailyCancel = null
      if (disposed) return
      runAuto('daily')
        .then(() => {
          if ((config.distillEvery || 'auto') === 'auto') return runDistill(ctx, config, { manual: false })
        })
        .catch(() => {})
        .finally(() => { scheduleDaily() })
    }, delay)
  }

  function sameLocalDay(isoOrMs, nowMs = Date.now()) {
    if (!isoOrMs) return false
    const a = new Date(isoOrMs)
    const b = new Date(nowMs)
    if (Number.isNaN(a.getTime())) return false
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
  }

  async function runAuto(reason) {
    try {
      // 每轮自动开始前清掉上一轮的中止标记：那个标记只在 runNotebook 里清，
      // 而补跑的入口先检查它 —— 不清的话，一次余额中止会让之后每轮自动都静默跳过。
      runtime.quotaAbort = null
      runtime.hardAbort = null
      if (disposed) return          // 插件已停用：残留定时器不干活、也不落盘
      if (runtime.running) return
      const wsList = await resolveWorkspaces(ctx)

      // 开机补跑（catch-up）每日仅首次打开 DSH 时触发一次：
      // 如果今天（03:00 定时或更早一次开机）已经跑过自动整理，则本次重启/重载直接跳过。
      if (reason === 'catch-up') {
        if (sameLocalDay(runtime.lastAutoRun)) return 0
        for (const ws of wsList) {
          const dir = path.join(ws.path, 'memory')
          if (!existsSync(dir)) continue
          const st = await loadState(dir)
          if (sameLocalDay(st.lastAutoRun)) {
            runtime.lastAutoRun = st.lastAutoRun
            return 0
          }
        }
      }

      const autoItems = []
      let firstMemDir = ''
      for (const ws of wsList) {
        const dir = path.join(ws.path, 'memory')
        if (!existsSync(dir)) continue
        if (!firstMemDir) firstMemDir = dir
        const state = await loadState(dir)
        // auto：只续写「有本子 + 明确纳入自动」的对话，绝不自己开新本子
        // 必须 await res.run，否则只等完枚举就进入下一个工作区导致并发踩踏
        const res = await startBackfill(ctx, config, dir, state, { scope: 'auto', collect: autoItems })
        if (res?.run) await res.run
        if (runtime.quotaAbort || runtime.hardAbort) break   // 已中止：别的工作区也不再跑
      }
      const doneAt = new Date().toISOString()
      runtime.lastAutoRun = doneAt
      if (autoItems.length) {
        runtime.lastAutoBatch = { at: doneAt, reason, total: autoItems.length, items: autoItems }
        if (firstMemDir) {
          try {
            const st = await loadState(firstMemDir)
            st.lastAutoBatch = runtime.lastAutoBatch
            await saveState(firstMemDir, st)
          } catch { /* ignore */ }
        }
      }
      return wsList.length
    } catch (error) {
      runtime.lastError = `自动跑出错（${reason}）：${String(error?.message || error)}`
      if (disposed) return          // 已停用：错误只留在内存里，别去碰磁盘
      // 错误必须落盘，不然失败了谁也看不见
      try {
        for (const ws of await resolveWorkspaces(ctx)) {
          const dir = path.join(ws.path, 'memory')
          const s = await loadState(dir)
          s.lastError = runtime.lastError
          await saveState(dir, s)
        }
      } catch { /* ignore */ }
    }
  }

  // ══ 「记忆」设置栏用的小接口 ══════════════════════════════════════
  // GET  /api/dsh/memo  → 当前参数 + 上次检索留痕
  // POST /api/dsh/memo  → { patch: { alpha: 0.4 } }  改参数（走 settings.mutate，立即生效）
// ══ 配置完整性自检（2026-11-28 事故之后加的）══════════════════════════════
// 为什么要有：plugin_manager 反复开关会重写线上 profile 的 cordis.patch.yml，
// 把 memo 段整段丢掉（11-28 就是这样丢了 provider/model，插件跟随会话默认模型跟到 gemini，
// 每轮秒挂）。参数丢了会回落到 DEFAULTS，运行不至于坏，但面板上看不见、也没人知道发生过。
// 这里在启动时核对一遍：缺哪个就用 settings.mutate 写回默认值（和面板改参数走同一条通道，
// 不手改 YAML），并把「补了什么」记进 lastDiag.configRestored。
const REQUIRED_CONFIG = [
  ['dailyAt', () => DEFAULTS.dailyAt],
  ['catchUpDelayMs', () => DEFAULTS.catchUpDelayMs],
  ['toolLog', () => DEFAULTS.toolLog],
  ['toolMaxChars', () => DEFAULTS.toolMaxChars],
  ['toolLedgerMaxLines', () => DEFAULTS.toolLedgerMaxLines],
]
const REQUIRED_RELATIONAL = ['algorithm', 'alpha', 'halfLifeDays', 'relatedTopics', 'relatedOldMax',
  'minWeight', 'topicTopK', 'carryTopN', 'carryRecentN', 'neighborK', 'crossCarryMax']

async function checkConfigIntegrity(ctx, config) {
  try {
    const svc = ctx.get('settings')
    if (!svc?.describe || !svc?.mutate) return { restored: [], note: '宿主没有 settings 服务' }
    const me = (svc.describe({ redactSecrets: true }) || [])
      .find((d) => d.ns === 'memo' || String(d.ns || '').endsWith(':memo'))
    if (!me) return { restored: [], note: '找不到 memo 的 settings 描述符' }
    // 必须读未经过 DEFAULTS 兜底的 rawConfig（优先叠加 me.values 若宿主提供），
    // 否则字段丢失（undefined）会被 config 的 getter 掩盖成默认值，导致自检永远误判「配置完整」。
    const rawRel = unwrap(rawConfig?.relational) || {}
    const ops = []
    const restored = []
    for (const [key, dflt] of REQUIRED_CONFIG) {
      const cur = unwrap(rawConfig ? rawConfig[key] : undefined)
      if (cur === undefined || cur === null || (typeof cur === 'string' && !cur.trim())) {
        ops.push({ op: 'set', path: [key], value: dflt() })
        restored.push(key)
      }
    }
    for (const key of REQUIRED_RELATIONAL) {
      const cur = rawRel[key]
      if (cur === undefined || cur === null) {
        ops.push({ op: 'set', path: ['relational', key], value: DEFAULTS.relational[key] })
        restored.push('relational.' + key)
      }
    }
    runtime.lastConfigCheckAt = new Date().toISOString()
    if (!ops.length) return { restored: [], note: '配置完整' }
    await svc.mutate(me.ns, ops, me.revision)
    runtime.lastConfigRestore = { at: new Date().toISOString(), restored }
    return { restored }
  } catch (error) {
    return { restored: [], note: '自检失败：' + String(error?.message || error) }
  }
}

  function mountControlApi() {
    onService('webServer', (subCtx, ws) => {
      subCtx.effect(() => ws.register({
        kind: 'exact',
        path: '/api/dsh/memo',
        handler: async (req, res) => {
        const send = (code, body) => {
          res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify(body))
        }
        const origin = String(req.headers.origin || '')
        const host = String(req.headers.host || '')
        if (req.method === 'POST' && origin) {
          let originHost = ''
          try { originHost = new URL(origin).host } catch { originHost = '' }
          if (!originHost || originHost !== host) return send(403, { ok: false, error: 'cross-site-request-rejected' })
        }
        try {
          if (req.method === 'GET') {
            const urlStr = String(req.url || '')
            let qParams = null
            try { qParams = new URL(urlStr, 'http://127.0.0.1').searchParams } catch { qParams = new URLSearchParams() }
            if (qParams.get('view') === 'board') {
              const htmlPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'lib', 'board.html')
              const html = await fs.readFile(htmlPath, 'utf8').catch(() => '<!doctype html><meta charset="utf-8"><title>阶段总览</title><p>找不到 lib/board.html</p>')
              res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
              res.end(html)
              return
            }
            if (qParams.get('board') === '1') {
              const sid = qParams.get('sid') || 'all'
              const range = qParams.get('range') || '7d'
              const data = await buildBoardData(sid, range)
              return send(200, data)
            }
          }
          const svc = ctx.get('settings')
          if (!svc?.describe) return send(503, { ok: false, error: '宿主没有 settings 服务' })
          const descriptors = svc.describe({ redactSecrets: true }) || []
          const me = descriptors.find((d) => d.ns === 'memo' || String(d.ns || '').endsWith(':memo'))
          if (!me) return send(404, { ok: false, error: '没找到本插件的配置命名空间' })

          if (req.method === 'GET') {
            const urlStr = String(req.url || '')
            const isLite = /[?&]lite=1(?:&|$)/.test(urlStr)
            if (isLite) {
              const last = runtime.lastDiag ? { dir: lastRunDir, diag: runtime.lastDiag } : await readLastRun()
              const wsList = await resolveWorkspaces(ctx)
              return send(200, {
                ok: true,
                hasWorkspace: wsList.length > 0,
                workspaceCount: wsList.length,
                params: {
                  priceInPerM: config.priceInPerM ?? DEFAULTS.priceInPerM,
                  priceOutPerM: config.priceOutPerM ?? DEFAULTS.priceOutPerM,
                },
                lastError: runtime.lastError || null,
                lastRun: last.diag || null,
                lastAutoBatch: runtime.lastAutoBatch || null,
                running: runtime.running
                  ? {
                      done: runtime.running.done || 0,
                      total: runtime.running.total || 1,
                      current: runtime.running.current || '',
                      sid: runtime.running.sid || '',
                      trigger: runtime.running.trigger || 'manual',
                      phase: runtime.phase || '',
                      phaseSince: runtime.phaseSince || 0,
                      startedAt: runtime.running.startedAt || 0,
                    }
                  : null,
              })
            }
            const isSessions = /[?&]sessions=1(?:&|$)/.test(urlStr)
            if (isSessions) {
              // 悬浮球点开时按需拉取：列出最近顶层对话，方便一键「整理一次」
              let list = []
              try {
                const sq = getSessionQuery(ctx)
                const all = (sq ? await sq.listSessions() : []) || []
                const top = all
                  .filter((r) => r?.header && !r.header.parentSession && !(r.header.delegationDepth > 0))
                  .sort((a, b) => (b.header.updatedAt || b.header.createdAt || 0) - (a.header.updatedAt || a.header.createdAt || 0))
                  .slice(0, 20)
                for (const r of top) {
                  const sid = r.header.id
                  const title = (await titleOf(ctx, sid)) || r.header.title || sid.slice(0, 14)
                  list.push({ sid, title })
                }
              } catch { /* ignore */ }
              if (!list.length) {
                for (const nb of await allNotebooks()) list.push({ sid: nb.sid, title: nb.folder })
              }
              return send(200, { ok: true, sessions: list })
            }
            const last = await readLastRun()
            // 单遍扫描：同时算出 notebooks 清单、隐藏清单和本子最多的 memoryRoot，避免重复读盘
            const dirs = await memoryDirs()
            const seen = new Set()
            const notebooks = []
            const hiddenSeen = new Set()
            const hiddenNotebooks = []
            let bestDir = last.dir || ''
            let bestCnt = -1
            for (const d of dirs) {
              const { visible, hidden } = listNotebooksSplit(d)
              if (visible.length > bestCnt) { bestCnt = visible.length; bestDir = d }
              for (const nb of visible) {
                if (seen.has(nb.sid)) continue
                seen.add(nb.sid)
                notebooks.push(nb)
              }
              for (const hb of hidden) {
                if (hiddenSeen.has(hb.sid)) continue
                hiddenSeen.add(hb.sid)
                hiddenNotebooks.push(hb)
              }
            }
            notebooks.sort((a, b) => String(a.folder).localeCompare(String(b.folder), 'zh'))
            hiddenNotebooks.sort((a, b) => String(a.folder).localeCompare(String(b.folder), 'zh'))
            const wsList = await resolveWorkspaces(ctx)
            const hostModels = await ensureHostModels(ctx, { force: true })
            const autoModel = pickAutoAlignedModel(hostModels)
            return send(200, {
              ok: true,
              hasWorkspace: wsList.length > 0,
              workspaceCount: wsList.length,
              ns: me.ns,
              revision: me.revision,
              params: {
                ...relParamsOf(config),
                // 0.2.3 归纳层的三个成本旋钮（顶层参数，面板要能看见才能调）
                distillMaxConfirm: config.distillMaxConfirm ?? DEFAULTS.distillMaxConfirm,
                distillMaxSummary: config.distillMaxSummary ?? DEFAULTS.distillMaxSummary,
                distillCandidateTop: config.distillCandidateTop ?? DEFAULTS.distillCandidateTop,
                distillMinScore: config.distillMinScore ?? DEFAULTS.distillMinScore,
                priceInPerM: config.priceInPerM ?? DEFAULTS.priceInPerM,
                priceOutPerM: config.priceOutPerM ?? DEFAULTS.priceOutPerM,
                mergeReasoning: config.mergeReasoning ?? DEFAULTS.mergeReasoning,
                recordReasoning: config.recordReasoning ?? DEFAULTS.recordReasoning,
                // 模型配置（空 = 自动对齐，非空 = 手动指定）
                provider: String(config.provider || '').trim(),
                model: String(config.model || '').trim(),
                toolLog: config.toolLog ?? DEFAULTS.toolLog,
                toolMaxChars: config.toolMaxChars ?? DEFAULTS.toolMaxChars,
                toolLedgerMaxLines: config.toolLedgerMaxLines ?? DEFAULTS.toolLedgerMaxLines,
                // 0.3.4 移植：JEV 判官的四个旋钮（面板「JEV 本地判官」卡读写）
                judgeMode: config.judgeMode ?? DEFAULTS.judgeMode,
                jevEndpoint: config.jevEndpoint ?? DEFAULTS.jevEndpoint,
                jevMinProb: config.jevMinProb ?? DEFAULTS.jevMinProb,
                jevTimeoutMs: config.jevTimeoutMs ?? DEFAULTS.jevTimeoutMs,
              },
              configCheck: { at: runtime.lastConfigCheckAt || null, restored: (runtime.lastConfigRestore || {}).restored || [] },
              hostModels,
              autoModel,
              effectiveModel: resolveRoute(ctx, config, 'record', hostModels),
              lastError: runtime.lastError || null,
              memoryRoot: (bestDir || last.dir) || '',
              lastRun: last.diag || null,
              running: runtime.running
                ? {
                    done: runtime.running.done || 0,
                    total: runtime.running.total || 1,
                    current: runtime.running.current || '',
                    phase: runtime.phase || '',
                    phaseSince: runtime.phaseSince || 0,
                    startedAt: runtime.running.startedAt || 0,
                  }
                : null,
              notebooks,
              hiddenNotebooks,
            })
          }

          if (req.method === 'POST') {
            const body = await readJson(req) || {}
            const dirs = await memoryDirs()
            let dirOf = lastRunDir || dirs[0] || path.join((await resolveWorkspaces(ctx))[0]?.path ?? '', 'memory')
            // 找到这个 sid 实际存在的那一份 memory/
            for (const d of dirs) {
              try {
                const st0 = JSON.parse((await fs.readFile(path.join(d, '.state.json'), 'utf8')).replace(/^\uFEFF/, ''))
                if (st0.notebooks?.[body.sid]) { dirOf = d; break }
              } catch { /* ignore */ }
            }

            // 动某一场：开关 / 模式 / 从列表删除（记忆文件保留）
            // 手动触发某一场的整理（等同在该对话里打 /memo，只是不需要人去敲）
            // 自检：用和插件一模一样的路径发一次极小请求，把完整错误链吐出来
            // 配置完整性自检：缺的用默认值写回，返回补了哪些
            if (body.action === 'cite') {
              const r = await resolveCite(body.text)
              return send(200, r)
            }

            if (body.action === 'configcheck') {
              const r = await checkConfigIntegrity(ctx, config)
              return send(200, { ok: true, ...r })
            }

            if (body.action === 'selftest') {
              const out = { ok: false }
              try {
                const hostModels = await ensureHostModels(ctx, { force: true })
                const route = resolveRoute(ctx, config, 'record', hostModels)
                out.route = route
    out.routeSource = io.routeSource || 'unknown'
                const controller = new AbortController()
                const timer = setTimeout(() => controller.abort(), 30000)
                const t0 = Date.now()
                const stream = (getLlm(ctx)?.stream || (() => { throw new Error('宿主 llm 服务未就绪') })).call(getLlm(ctx), {
                  provider: route.provider, model: route.model,
                  system: '只回一个字：好',
                  messages: [{ role: 'user', content: [{ type: 'text', text: '在吗' }] }],
                  maxTokens: 16, temperature: 0,
                  signal: controller.signal,
                })
                let text = ''
                for await (const chunk of stream) {
                  if (chunk.type === 'text-delta') text += chunk.text
                  else if (chunk.type === 'finish' && chunk.reason?.kind === 'error') {
                    out.finishError = chunk.reason.failure || chunk.reason
                  }
                }
                clearTimeout(timer)
                out.ok = !out.finishError
    out.ms = Date.now() - t0; out.text = text.slice(0, 40)
              } catch (error) {
                out.ms = out.ms || null
                out.error = { message: String(error?.message || error), name: error?.name, code: error?.code }
                const chain = []
                let cur = error?.cause
                for (let d = 0; cur && d < 6; d++) { chain.push({ name: cur?.name, message: String(cur?.message || cur), code: cur?.code }); cur = cur?.cause }
                out.cause = chain
                out.stack = String(error?.stack || '').split('\n').slice(0, 6)
              }
              return send(200, out)
            }

            if (body.action === 'run') {
              let sid = String(body.sid || '').trim()
              if (!sid) {
                // 自动识别当前对话：先按标题在全部顶层会话里精确/包含匹配，不再只截前 20 个
                const hintTitle = String(body.title || '').trim().toLowerCase()
                const sq = getSessionQuery(ctx)
                const all = (sq ? await sq.listSessions().catch(() => []) : []) || []
                const top = all.filter((r) => r?.header && !r.header.parentSession && !(r.header.delegationDepth > 0))
                if (hintTitle) {
                  let exactSid = ''
                  let partialSid = ''
                  // 先纯内存匹配 header.title（0 磁盘 I/O），命不中再逐个查 titleOf
                  for (const r of top) {
                    const t = String(r.header.title || '').trim().toLowerCase()
                    if (!t) continue
                    if (t === hintTitle) { exactSid = r.header.id; break }
                    if (!partialSid && (hintTitle.includes(t) || t.includes(hintTitle))) partialSid = r.header.id
                  }
                  if (!exactSid && !partialSid) {
                    for (const r of top) {
                      const t = ((await titleOf(ctx, r.header.id)) || r.header.title || '').trim().toLowerCase()
                      if (!t) continue
                      if (t === hintTitle) { exactSid = r.header.id; break }
                      if (!partialSid && (hintTitle.includes(t) || t.includes(hintTitle))) partialSid = r.header.id
                    }
                  }
                  sid = exactSid || partialSid
                }
              }
              if (!sid) return send(400, { ok: false, error: '无法自动识别当前对话，请直接在对话框打 /memo' })
              if (runtime.running) return send(200, { ok: false, error: '正在整理，稍等' })
              const targetHeader = ctx.get('sessions')?.get(sid)?.header
              if (targetHeader && !targetHeader.cwd) {
                return send(200, { ok: false, error: '当前对话未绑定工作区，请先在 DSH 左侧为对话指定一个工作文件夹' })
              }
              const started = await startCurrent(ctx, config, sid)
              return send(200, started ? { ok: true, started: true, sid } : { ok: false, error: '拿不到这一场的信息（请确认已绑定工作区）' })
            }

            if (body.action === 'notebook') {
              const st = await loadState(dirOf)
              const nb = st.notebooks?.[body.sid]
              if (!nb) return send(404, { ok: false, error: '没找到这一场' })
              if (body.delete === true) {
                nb.auto = false
                nb.hidden = true          // 从列表隐藏，但保留 lastSeq，避免以后重记一遍
              } else if (body.restore === true) {
                nb.hidden = false
                nb.updatedAt = new Date().toISOString()
              } else {
                if (typeof body.auto === 'boolean') nb.auto = body.auto
                nb.updatedAt = new Date().toISOString()
              }
              await saveState(dirOf, st)
              await updateIndex(dirOf, st)
              const { visible, hidden } = await allNotebooksSplit()
              return send(200, { ok: true, notebooks: visible, hiddenNotebooks: hidden })
            }

            const patch = body.patch && typeof body.patch === 'object' ? body.patch : {}
            const ops = []
            const TOP_LEVEL_KEYS = new Set(['provider', 'model', 'recordModel', 'mergeModel', 'modelMode', 'dailyAt', 'catchUpDelayMs', 'reportInChat', 'mergeReasoning', 'recordReasoning', 'priceInPerM', 'priceOutPerM', 'toolLog', 'toolMaxChars', 'toolLedgerMaxLines', 'maxCallsPerRun', 'callTimeoutMs', 'maxChunkChars', 'assignBatch',
              'judgeMode', 'jevEndpoint', 'jevMinProb', 'jevTimeoutMs'])   // 0.3.4：JEV 判官旋钮走顶层键
            for (const [k, v] of Object.entries(patch)) {
              const p = TOP_LEVEL_KEYS.has(k) ? [k] : (k.startsWith('distill') ? [k] : (k.includes('.') ? k.split('.') : ['relational', k]))
              let val = v
              if (p[0] === 'relational' && p[1]) {
                const checked = clampRelationalValue(p[1], v)
                if (!checked.ok) return send(400, { ok: false, error: checked.error })
                val = checked.value
              }
              ops.push({ op: 'set', path: p, value: val })
            }
            if (!ops.length) return send(400, { ok: false, error: '没有要改的字段' })
            await svc.mutate(me.ns, ops, me.revision)
            return send(200, { ok: true })
          }

          return send(405, { ok: false, error: '只支持 GET / POST' })
        } catch (error) {
          return send(500, { ok: false, error: String(error?.message || error) })
        }
      },
      }))
    })
  }

  function readJson(req) {
    return new Promise((resolve) => {
      let raw = ''
      req.on('data', (c) => { raw += c; if (raw.length > 65536) req.destroy() })
      req.on('end', () => { try { resolve(JSON.parse(raw || '{}')) } catch { resolve(null) } })
      req.on('error', () => resolve(null))
    })
  }

  // 所有有 memory/ 的工作区目录（记忆是按工作区各存一份的）
  async function memoryDirs() {
    const out = []
    for (const ws of await resolveWorkspaces(ctx)) {
      const dir = path.join(ws.path, 'memory')
      if (existsSync(path.join(dir, '.state.json'))) out.push(dir)
    }
    return out
  }

// 条数缓存：每次轮询都整份读本子太贵（大本子可能几 MB）。
// 用 (mtime, size) 当键，文件没动就直接用上次数出来的条数。
const countCache = new Map()   // path -> { key, count }
function countEntriesFast(file) {
  // 注意：fs 是 node:fs/promises，没有 statSync —— 这里必须用从 node:fs 显式导入的 statSync。
  // 2026-12-01 修：之前误用 fs.statSync，每次抛异常被 catch 吞成 0，面板上所有本子都显示「0 条」。
  try {
    const st = statSync(file)
    const key = st.mtimeMs + ':' + st.size
    const hit = countCache.get(file)
    if (hit && hit.key === key) return hit.count
    const md = readFileSync(file, 'utf8')
    const count = (md.match(/^\[/gm) || []).length
    countCache.set(file, { key, count })
    return count
  } catch { return null }   // null = 数不出来（文件不在/读失败），别伪装成 0 条
}

// 设置页要的对话清单：拆成可见列表与已隐藏列表，顺手数条数和待补缺口数
function listNotebooksSplit(dir) {
  try {
    const visible = []
    const hidden = []
    const st = JSON.parse(readFileSync(path.join(dir, '.state.json'), 'utf8').replace(/^\uFEFF/, ''))
    for (const [sid, e] of Object.entries(st.notebooks || {})) {
      if (!e?.folder) continue
      const count = countEntriesFast(path.join(dir, e.folder, '记忆.md'))
      const item = {
        sid,
        folder: e.folder,
        count,
        auto: e.auto === true,
        failedCount: Array.isArray(e.failedRanges) ? e.failedRanges.length : 0,
        updatedAt: e.updatedAt || null,
      }
      if (e.hidden === true) hidden.push(item)
      else visible.push(item)
    }
    visible.sort((a, b) => String(a.folder).localeCompare(String(b.folder), 'zh'))
    hidden.sort((a, b) => String(a.folder).localeCompare(String(b.folder), 'zh'))
    return { visible, hidden }
  } catch { return { visible: [], hidden: [] } }
}

function listNotebooks(dir) {
  return listNotebooksSplit(dir).visible
}

  // 所有工作区的对话清单合并（sid 唯一）
  async function allNotebooksSplit() {
    const seen = new Set()
    const hiddenSeen = new Set()
    const visible = []
    const hidden = []
    for (const dir of await memoryDirs()) {
      const part = listNotebooksSplit(dir)
      for (const nb of part.visible) {
        if (seen.has(nb.sid)) continue
        seen.add(nb.sid)
        visible.push(nb)
      }
      for (const hb of part.hidden) {
        if (hiddenSeen.has(hb.sid)) continue
        hiddenSeen.add(hb.sid)
        hidden.push(hb)
      }
    }
    visible.sort((a, b) => String(a.folder).localeCompare(String(b.folder), 'zh'))
    hidden.sort((a, b) => String(a.folder).localeCompare(String(b.folder), 'zh'))
    return { visible, hidden }
  }

  async function allNotebooks() {
    return (await allNotebooksSplit()).visible
  }

  // 「上次整理」要显示的是最近跑过的那一次 —— 以前固定看当前工作区，
  // 于是你在 A 工作区整理完，面板却显示 B 工作区更早的一次，看不懂。
  // 现在把每个工作区的 lastDiag 都读出来，取 at 最新的那一份。
  async function readLastRun() {
    try {
      const fallback = lastRunDir || path.join((await resolveWorkspaces(ctx))[0]?.path ?? '', 'memory')
      let best = { dir: fallback, diag: (await loadState(fallback)).lastDiag || null }
      let dirs = []
      try { dirs = await memoryDirs() } catch { dirs = [fallback] }
      for (const d of dirs) {
        if (d === best.dir) continue
        let diag = null
        try { diag = (await loadState(d)).lastDiag || null } catch { diag = null }
        if (!diag) continue
        const t = Date.parse(diag.at || '') || 0
        const cur = Date.parse(best.diag?.at || '') || 0
        if (t > cur) best = { dir: d, diag }
      }
      return best
    } catch { return { dir: '', diag: null } }
  }

  function catchUpOnBoot() {
    // 等 catchUpDelayMs（默认 2 分钟）：避开刚开 DSH 那一条对话
    ctx.effect(() => defer(() => { runAuto('catch-up') }, config.catchUpDelayMs))
  }

  function refreshViewsOnBoot() {
    // 改渲染方式不用等下次跑模型才看到：4 秒后只重渲染 md，不调模型
    ctx.effect(() => defer(async () => {
      try {
        for (const ws of await resolveWorkspaces(ctx)) {
          const dir = path.join(ws.path, 'memory')
          if (!existsSync(dir)) continue
          await updateIndex(dir, await loadState(dir))
        }
        // 仅当 distillEvery === 'boot' 时在开机刷归纳（遵循配置口径）
        if ((config.distillEvery || 'auto') === 'boot') {
          await runDistill(ctx, config, { manual: false })
        }
      } catch { /* ignore */ }
    }, 4000))
  }

  // 工作区列表：同时兼容 DSH 0.3（ws.path）与 DSH 0.4（reg.environments.mainDirectory(ws.defaultEnvironmentId)）
  async function resolveWorkspaces(ctx) {
    let reg = null
    let list = []
    try {
      reg = getSvc(ctx, 'workspaceRegistry')
      if (reg && typeof reg.list === 'function') list = (await reg.list()) || []
    } catch { /* ignore */ }
    const out = []
    const seen = new Set()
    const pushWs = (p, title) => {
      const dir = String(p || '').trim()
      if (!dir) return
      const key = normPath(dir)
      if (seen.has(key)) return
      seen.add(key)
      out.push({ path: dir, title: title || path.basename(dir) })
    }
    for (const ws of list) {
      let p = ws?.path || ''
      if (!p && ws?.defaultEnvironmentId && reg?.environments) {
        try {
          if (typeof reg.environments.mainDirectory === 'function') {
            p = reg.environments.mainDirectory(ws.defaultEnvironmentId) || ''
          }
          if (!p && typeof reg.environments.get === 'function') {
            const env = reg.environments.get(ws.defaultEnvironmentId)
            const r0 = Array.isArray(env?.resources) ? env.resources[0] : null
            p = r0?.path || r0?.directory || ''
          }
        } catch { /* ignore */ }
      }
      if (!p && typeof ws?.getSessionHeaders === 'function') {
        try {
          const hdrs = ws.getSessionHeaders() || []
          const hit = hdrs.find((h) => h?.cwd)
          if (hit?.cwd) p = hit.cwd
        } catch { /* ignore */ }
      }
      if (p) pushWs(p, ws?.title)
    }
    // 兜底：若 registry 未返回路径，从顶层会话 header.cwd 收集已有工作区
    if (!out.length) {
      try {
        const sq = getSessionQuery(ctx)
        const all = (sq && typeof sq.listSessions === 'function') ? ((await sq.listSessions()) || []) : []
        for (const r of all) {
          if (r?.header?.cwd && !r.header.parentSession && !(r.header.delegationDepth > 0)) {
            pushWs(r.header.cwd)
          }
        }
      } catch { /* ignore */ }
    }
    runtime.knownDirs = out.map((w) => path.join(w.path, 'memory')).filter((d) => existsSync(path.join(d, '目录.md')))
    return out
  }

  // 列出某个目录下的候选对话（排除子会话/委托会话——它们的日志是
  // 上一场的边角料，混进来会污染条目）
  async function listCandidates(ctx, ws) {
    const sq = getSessionQuery(ctx)
    const all = (sq ? await sq.listSessions() : []) || []
    const target = normPath(ws.path)
    return all
      .filter((r) => r?.header && !r.header.parentSession && !(r.header.delegationDepth > 0))
      .filter((r) => r.header.cwd && normPath(r.header.cwd) === target)
      .sort((a, b) => (b.header.createdAt || 0) - (a.header.createdAt || 0))
  }

  // 只跑当前这一场（手动 /memo）：不 listSessions、不碰别的对话
  // 整理完成后，主动往那一场对话里汇报「这一段你在做什么」。
  // 为什么用 followup：插件的整理是在后台跑的，命令当场就返回了，想让用户看到结果
  // 只能往会话里塞一条消息。只给手动 /memo 用，自动（03:00 / 开机补跑）不打扰。
  // deepseek-flash 官方价（元/百万 token）：工作日 9-12、14-18 为高峰，其余半价。
  // 只用来估算「这一轮整理本身」花掉的钱；聊天、对话上下文的费用不在这里。
  function estimateCostYuan(inTok, outTok) {
    const d = new Date()
    const day = d.getDay()
    const h = d.getHours()
    const peak = day !== 0 && day !== 6 && ((h >= 9 && h < 12) || (h >= 14 && h < 18))
    const pin = Number(config.priceInPerM) > 0 ? Number(config.priceInPerM) : (peak ? 2 : 1)
    const pout = Number(config.priceOutPerM) > 0 ? Number(config.priceOutPerM) : (peak ? 8 : 4)
    return ((inTok || 0) / 1e6) * pin + ((outTok || 0) / 1e6) * pout
  }
  async function postRunReport(ctx, sid) {
    try {
      const sc = ctx.get('sessionController')
      if (!sc?.resolveAgent) return
      const header = ctx.get('sessions')?.get(sid)?.header
      if (!header?.cwd) return
      const dir = dirOf(header)
      const state = await loadState(dir)
      const entry = state.notebooks?.[sid]
      if (!entry || entry.hidden) return
      const d = (state.lastDiag && state.lastDiag.sid === sid) ? state.lastDiag : {}
      const p = entry.profile || {}
      const headLine = d.reason === 'quota'
        ? '这一轮因模型余额不足提前中止了（已记部分已保留）。'
        : d.reason === 'aborted'
          ? '这一轮因连续失败提前熔断了（已记部分已保留）。'
          : d.reason === 'partial'
            ? '这一轮整理完了，但有部分分段/批次失败（下次 /memo 会自动补跑）。'
            : '这一轮整理完了。'
      const lines = [headLine]
      if (p.what) lines.push(`这一段你在做：${p.what}`)
      if (p.where) lines.push(`涉及：${p.where}`)
      if (Array.isArray(p.keywords) && p.keywords.length) lines.push(`关键词：${p.keywords.slice(0, 8).join(' · ')}`)
      const bits = []
      if (d.added > 0) bits.push(`+${d.added} 条`)
      else bits.push('无新增')
      if (d.entries) bits.push(`共 ${d.entries} 条`)
      if (d.merge?.batches) bits.push(`${d.merge.batches} 批归类`)
      if (d.io?.ms) bits.push(d.io.ms < 60000 ? `用时 ${(d.io.ms / 1000).toFixed(0)} 秒` : `用时 ${(d.io.ms / 60000).toFixed(1)} 分钟`)
      if (bits.length) lines.push(`本子：${bits.join(' · ')}`)
      const yuan = estimateCostYuan(d.io?.inTok, d.io?.outTok)
      if (yuan > 0) lines.push(`本轮花费：${yuan < 0.01 ? '¥' + yuan.toFixed(4) : '¥' + yuan.toFixed(2)}（只算整理本身，不含对话）`)
      const text = lines.join('\n')
      const resolved = await sc.resolveAgent(sid)
      if (!resolved || resolved.error || !resolved.agent) return
      // source 用 cordis-host-runner（插件触发）：聊天界面会把它渲染成一张插件卡片，
      // 而不是「用户说的话」——用 'user' 时那条消息会出现在用户的输入框里，很像他打的。
      resolved.agent.followup({
        role: 'user',
        id: randomUUID(),
        content: [{ type: 'text', text }],
        source: { kind: 'cordis-host-runner', summary: `记忆整理完成 · ${entry.folder}` },
      })
    } catch { /* 汇报失败不影响整理结果 */ }
  }

  async function startCurrent(ctx, config, sid, opts = {}) {
    // 立刻占锁，再去做 await —— 否则两个快速 /memo 会双双通过入口守卫（TOCTOU），
    // 并发跑两轮：双倍模型费、io 仪表互串、state 交错保存。
    const job = { done: 0, total: 1, current: '', sid, trigger: 'manual', startedAt: Date.now() }
    runtime.running = job
    readCount = 0
    const header = ctx.get('sessions')?.get(sid)?.header
    if (!header?.cwd) { runtime.running = null; return null }   // 已经占了锁，早退必须放锁
    const dir = dirOf(header)
    const state = await loadState(dir)
    // 「纳入自动」先记下来：即使这次整理失败，意图也不丢
    if (opts.auto) {
      state.notebooks[sid] = { ...(state.notebooks[sid] || {}), auto: true, cwd: header.cwd }
      await saveState(dir, state)
    }
    ;(async () => {
      try {
        job.current = `《${await titleOf(ctx, sid)}》`
        const rec = { header, id: sid }
        const r = await runNotebook(ctx, config, rec, state, dir, { trigger: 'manual' })
        job.done = 1
        runtime.lastReport = r.calls
          ? `上次整理完成：本子现在 ${r.entries} 条（${r.calls} 次模型调用）`
          : '上次整理：这一段没有新结论，本子没动'
        if (config.reportInChat !== false) await postRunReport(ctx, sid)
      } catch (error) {
        runtime.lastError = String(error?.message || error)
        runtime.lastReport = `上次整理失败：${runtime.lastError}`
        try {
          const s = await loadState(dir)
          s.lastError = runtime.lastError
          await saveState(dir, s)
        } catch { /* ignore */ }
      } finally {
        runtime.lastDoneAt = Date.now()
        runtime.running = null
    runtime.phase = ''
      }
    })()
    return job
  }

  // 自动跑的回溯入口：枚举所有候选，按预算一场一场跑
  function startBackfill(ctx, config, dir, state, opts = {}) {
    const job = { done: 0, total: 0, current: '', sid: '', trigger: 'auto', startedAt: Date.now() }
    runtime.running = job
    readCount = 0
    const enumerated = (async () => {
      const plan = []
      const target = dir   // 调用方已经算好这份 memory/ 属于哪个工作区
      if (!target) return plan
      for (const rec of await listCandidates(ctx, { path: path.dirname(dir) })) {
        const sid = rec.header.id
        const entry = state.notebooks[sid]
        // auto 模式：只续写「有本子 + 开了自动」的对话
        if (!(entry?.folder && entry.auto === true)) continue
        // 没有进度就整场跑；有进度就看日志有没有新事件。
        // 例外：本子里还有「没归主题」的条目时也算有活干 —— 上次整理被打断
        // （比如插件重载）会留下这种残局，否则它永远没人管：没新事件就永远被跳过。
        const seq = entry.lastSeq ?? -1
        const last = await lastSeqOf(ctx, sid)
        const hasUntagged = (() => {
          try {
            const mdFile = path.join(target, entry.folder, '记忆.md')
            const md = existsSync(mdFile) ? readFileSync(mdFile, 'utf8') : ''
            return parseNotebook(md).entries.some((e) => !e.topic)
          } catch { return false }
        })()
        const hasFailed = Array.isArray(entry.failedRanges) && entry.failedRanges.length > 0
        if (seq >= last && !hasUntagged && !hasFailed) continue
        plan.push({ ws: { path: target }, rec })
      }
      return plan
    })()
    const run = (async () => {
      try {
        const plan = await enumerated
        job.total = plan.length
        if (!plan.length) return
        let calls = 0
        for (const item of plan) {
          // 上一本因为余额不足中止了：剩下的本子不再试（每本都会白烧一次请求）
          if (runtime.quotaAbort || runtime.hardAbort) break
          job.sid = item.rec.header.id
          job.current = `《${await titleOf(ctx, item.rec.header.id)}》`
          const budget = Math.max(0, config.maxCallsPerRun - calls)
          if (!budget) {
            runtime.lastError = '这一轮调用次数用完了，再打一次 /memo 继续'
            break
          }
          const s = await loadState(dir)
          const used = await runNotebook(ctx, config, item.rec, s, dir, { budget, trigger: 'auto' })
          calls += used.calls
          if (Array.isArray(opts.collect) && used.diag) {
            const d = used.diag
            opts.collect.push({
              sid: d.sid || item.rec.header.id,
              folder: d.folder || '',
              reason: d.reason || 'ok',
              added: d.added || 0,
              entries: d.entries || 0,
              wallMs: d.wallMs || (d.io && d.io.ms) || 0,
              io: d.io ? { ms: d.io.ms || 0, calls: d.io.calls || 0, inTok: d.io.inTok || 0, outTok: d.io.outTok || 0 } : {},
              summary: d.summary || null,
              error: d.error || null,
            })
          }
          job.done++
        }
      } catch (error) {
        runtime.lastError = String(error?.message || error)
        try {
          const s = await loadState(dir)
          s.lastError = runtime.lastError
          await saveState(dir, s)
        } catch { /* ignore */ }
      } finally {
        // 心跳写在最后（跑的过程中 state 被 saveState 动过，
        // 早写会被旧的内存副本盖掉 —— 0.1.0 就是这么丢过的）
        if (opts.scope === 'auto') {
          try {
            const s = await loadState(dir)
            s.lastAutoRun = new Date().toISOString()
            s.lastAutoSeen = job.total
            if (runtime.lastError) s.lastError = runtime.lastError
            await saveState(dir, s)
          } catch { /* ignore */ }
        }
        runtime.running = null
    runtime.phase = ''
      }
    })()
    return enumerated.then((plan) => ({ total: plan.length, job, run }))
  }

  // ══ §6 主流程 runNotebook ═══════════════════════════════════════
  // 跑一场对话：读日志 → 记录 → 合并 → 并筐 → 拆筐 → 原子落盘。
  // 返回这次用掉的模型调用次数（自动跑要用它做预算）。

  async function runNotebook(ctx, config, rec, state, dir, opts = {}) {
    const runStartMs = Date.now()
    const sid = rec.header.id
    const title = await titleOf(ctx, sid)
    const entry = state.notebooks[sid] || null

    // 一场一个文件夹，文件夹名 = 侧边栏对话名（改名会跟过去）
    const desired = buildFolderName(title, sid, state, entry)
    let folder = entry?.folder || desired
    let folderPath = path.join(dir, folder)
    let filePath = path.join(folderPath, '记忆.md')
    let current = ''
    try { current = await fs.readFile(filePath, 'utf8') } catch { current = '' }
    // 状态说整理过但文件没了（被删了/挪了）→ 当首跑重建，别默默跳过
    const fromSeq = (!current && entry) ? -1 : (entry?.lastSeq ?? -1)
    // 工具流水使用独立游标 lastToolSeq，与记忆记录的 lastSeq 解耦，彻底幂等
    const fromToolSeq = (!current && entry) ? -1 : (entry?.lastToolSeq ?? fromSeq)

    runtime.phase = 'reading'; runtime.phaseSince = Date.now()
    const readT0 = Date.now()
    readCount++
    const sq = getSessionQuery(ctx)
    const snapshot = sq ? await sq.readSession(sid) : null
    const readMs = Date.now() - readT0
    const all = snapshot.events || []
    const events = all.filter((e) => e.seq > fromSeq)          // 只处理 lastSeq 之后的新增
    const chunks = chunkItems(renderItems(events, config), config.maxChunkChars)
    const maxEventSeq = events.length ? Math.max(...events.map((e) => e.seq)) : fromSeq

    // ── ⓪ 工具调用流水（0.2.8 移植）：旁录、0 模型、不进载荷 ────────────
    const toolEvents = all.filter((e) => e.seq > fromToolSeq)
    const toolCalls = collectToolEvents(toolEvents, config)
    let lastToolSeq = fromToolSeq
    let toolDiag = null
    if (toolCalls.length) {
      try {
        toolDiag = await flushToolLedger(dir, folder, title, toolCalls, state, sid, config)
        lastToolSeq = Math.max(fromToolSeq, ...toolEvents.map((e) => e.seq))
        state.notebooks[sid] = { ...(state.notebooks[sid] || {}), folder, title, lastToolSeq, hidden: false, updatedAt: new Date().toISOString() }
        await saveState(dir, state)
      } catch (error) {
        // 流水是旁录：它出岔子不许把 记录/合并 带崩
        runtime.lastError = `工具流水没写成（不影响本体）：${String(error?.message || error).slice(0, 100)}`
        toolDiag = null
      }
    } else if (toolEvents.length && entry) {
      lastToolSeq = Math.max(fromToolSeq, ...toolEvents.map((e) => e.seq))
    }

    // 之前记录失败的缺口区间：仅补跑 lastSeq 之前（已被跳过）的缺口，避免与本次新事件重复
    let failedRanges = Array.isArray(entry?.failedRanges) ? entry.failedRanges.map((r) => ({ ...r })) : []
    const retryChunks = []
    const emptyRetryRanges = []
    for (const r of failedRanges) {
      if (r.from > fromSeq) continue
      const slice = all.filter((e) => e.seq >= r.from && e.seq <= r.to)
      const rc = chunkItems(renderItems(slice, config), config.maxChunkChars)
      if (!rc.length) { emptyRetryRanges.push(r); continue }
      for (const c of rc) retryChunks.push({ ...c, _retryRange: r })
    }
    if (emptyRetryRanges.length) {
      failedRanges = failedRanges.filter((r) => !emptyRetryRanges.some((e) => e.from === r.from && e.to === r.to))
    }

    // 统计碎主题及其指纹（用于判断本轮有没有新碎主题，没变就跳过并筐，避免每次 /memo 空烧）
    const calcSmallSig = (list) => {
      const cnt = new Map()
      for (const e of list) if (e.topic) cnt.set(e.topic, (cnt.get(e.topic) || 0) + 1)
      const small = list.filter((e) => e.topic && (cnt.get(e.topic) || 0) <= config.smallTopicMax)
      const names = [...new Set(small.map((e) => e.topic))].sort()
      return { small, smallTopics: names.length, sig: names.length ? hashOf(names.join('\n') + '|' + small.length) : '' }
    }

    // 没有新事件也要检查欠账：没打主题的条目 / 有未并过的新碎主题 / 失败缺口 → 照样跑
    const entriesBefore = parseNotebook(current).entries
    const untaggedBefore = entriesBefore.filter((e) => !e.topic).length
    const smallBeforeInfo = calcSmallSig(entriesBefore)
    const smallBeforeDirty = smallBeforeInfo.smallTopics >= 2 && smallBeforeInfo.sig !== entry?.lastSmallSig
    if (!chunks.length && !retryChunks.length && !untaggedBefore && !smallBeforeDirty) {
      // 推进 lastSeq 覆盖尾部的纯工具/纯系统事件，防止自动整理反复空跑
      if (toolDiag || (events.length > 0 && entry)) {
        state.notebooks[sid] = {
          ...(state.notebooks[sid] || {}),
          folder, title,
          lastSeq: Math.max(fromSeq, maxEventSeq),
          lastToolSeq,
          profile: entry?.profile ?? null,
          hidden: false,
          updatedAt: new Date().toISOString(),
        }
      }
      // 没东西可写，但把「这次读到什么形状」记进诊断，排查用
      const hist = {}
      for (const e of all) hist[e.type] = (hist[e.type] || 0) + 1
      state.lastDiag = {
        sid, folder, at: new Date().toISOString(), reason: toolDiag ? 'tools-only' : 'no-text',
        trigger: opts.trigger || 'auto',
        entries: entriesBefore.length,
        summary: entry?.profile || null,
        ...(toolDiag ? { tools: toolDiag } : {}),
        total: all.length, afterSeq: events.length, chars: 0,
        sample: all.slice(0, 3).map((e) => ({ type: e.type, keys: Object.keys(e.data || {}) })),
        hist,
      }
      runtime.lastDiag = state.lastDiag
      await saveState(dir, state)
      return { calls: 0, entries: entriesBefore.length, diag: state.lastDiag }
    }

    const hostModels = await ensureHostModels(ctx)
    const routeRecord = resolveRoute(ctx, config, 'record', hostModels)
    const routeMerge = resolveRoute(ctx, config, 'merge', hostModels)
    let calls = 0
    let md = current
    let lastSeq = fromSeq
    let profile = entry?.profile || null

    const parsedBefore = parseNotebook(current)
    let entries = parsedBefore.entries
    if (parsedBefore.profile.what || parsedBefore.profile.where) {
      profile = mergeProfile(profile, parsedBefore.profile)
    }

    // ── ① 记录：一段一落盘。断了能续，一段失败不拉垮整场 ─────────
    // （这是 0.1.0 那次 10:42:47 首跑失败之后修的：当时一段 JSON 断了
    //  整场作废；现在每段记完立刻 appendFile + 存 lastSeq）
    runtime.phase = 'recording'; runtime.phaseSince = Date.now()
    ioReset()   // 每轮从零开始记：否则同一进程里第二次跑会把上一次的 token 累进来
    runtime.quotaAbort = null   // 上一轮的余额中止不要带到这一轮
    runtime.hardAbort = null    // 连续失败熔断（和余额中止分开记，原因不同）
    let consecutiveFails = 0     // 记录阶段：连续几段失败
    let merged = false
    let added = 0
    let chunkFails = 0
    const profileBefore = JSON.stringify(profile)
    const allRecordChunks = [...retryChunks, ...chunks]
    const addFailedRange = (from, to, reason) => {
      if (!failedRanges.some((r) => r.from === from && r.to === to)) {
        failedRanges.push({ from, to, reason: String(reason || '').slice(0, 80), at: new Date().toISOString() })
      }
    }
    const clearFailedRange = (from, to) => {
      failedRanges = failedRanges.filter((r) => !(r.from === from && r.to === to))
      const marker = `（seq ${from}~${to}）`
      const beforeLen = entries.length
      entries = entries.filter((e) => !(e.text.startsWith('⚠️ 这一段没记成') && e.text.includes(marker)))
      if (entries.length !== beforeLen) merged = true
    }
    const saveProgress = async () => {
      state.notebooks[sid] = {
        ...(state.notebooks[sid] || {}),
        folder, title, lastSeq, lastToolSeq, profile,
        failedRanges: failedRanges.length ? failedRanges : undefined,
        hidden: false,
        updatedAt: new Date().toISOString(),
      }
      if (!failedRanges.length) delete state.notebooks[sid].failedRanges
      await saveState(dir, state)
    }
    for (const chunk of allRecordChunks) {
      if (opts.budget !== undefined && io.calls >= opts.budget) break
      const lines = []
      let rec2 = null
      let abortedHere = false
      const from = chunk.seqs[0]
      const to = chunk.seqs[chunk.seqs.length - 1]
      try {
        rec2 = await askRecord(ctx, routeRecord, title, profile, chunk)
        calls = io.calls
      } catch (error) {
        calls = io.calls
        // 这一段失败了：先别急着写占位。等几秒原地重试一次 —— 断网往往是「一段时间」不通，
        // 攒到本轮末尾再试会等太久（记录是有顺序的），所以这里短退避重试。
        if (error?.quota || isQuotaError(error)) {
          runtime.quotaAbort = String(error?.message || error)
          chunkFails++
          const e = { time: fmtTime(Date.now()), type: '事实', topic: '', text: `⚠️ 这一段没记成（seq ${from}~${to}）：${String(error?.message || error).slice(0, 80)}` }
          entries.push(e); lines.push(renderEntryLine(e)); runtime.lastError = e.text
          addFailedRange(from, to, error?.message || error)
          abortedHere = true
        } else {
          let retried = null
          for (const wait of [3000, 8000]) {
            if (opts.budget !== undefined && io.calls >= opts.budget) break
            io.transientRetries = (io.transientRetries || 0) + 1
            await new Promise((r) => setTimeout(r, wait))
            try {
              retried = await askRecord(ctx, routeRecord, title, profile, chunk)
              calls = io.calls
              break
            } catch (error2) {
              calls = io.calls
              if (error2?.quota || isQuotaError(error2)) { runtime.quotaAbort = String(error2?.message || error2); break }
              error = error2   // 换最新一次的错误信息去写占位
            }
          }
          if (retried) { rec2 = retried }   // 重试成功：当正常一段处理
          else if (runtime.quotaAbort) {
            chunkFails++
            const e = { time: fmtTime(Date.now()), type: '事实', topic: '', text: `⚠️ 这一段没记成（seq ${from}~${to}）：${String(runtime.quotaAbort).slice(0, 80)}` }
            entries.push(e); lines.push(renderEntryLine(e)); runtime.lastError = e.text
            addFailedRange(from, to, runtime.quotaAbort)
            abortedHere = true
          } else {
            // 三次都不成：才写占位并记进 failedRanges，下轮自动补跑（若是重跑旧失败段且本子里已有同区间占位，不再重复追加）
            chunkFails++
            const stubPrefix = `⚠️ 这一段没记成（seq ${from}~${to}）`
            const stubText = `${stubPrefix}：${String(error?.message || error).slice(0, 80)}`
            const alreadyStubbed = chunk._retryRange && entries.some((x) => String(x?.text || '').startsWith(stubPrefix))
            if (!alreadyStubbed) {
              const e = { time: fmtTime(Date.now()), type: '事实', topic: '', text: stubText }
              entries.push(e)
              lines.push(renderEntryLine(e))
            }
            runtime.lastError = stubText
            addFailedRange(from, to, error?.message || error)
            // 连续失败熔断：网络一直不通时，别把整本都写成占位条目
            if (++consecutiveFails >= 3) {
              runtime.hardAbort = `连续 ${consecutiveFails} 段没记成，已中止`
              abortedHere = true
            }
          }
        }
      }
      if (rec2) {
        consecutiveFails = 0   // 这一段成了，连续失败重新计
        if (chunk._retryRange) clearFailedRange(chunk._retryRange.from, chunk._retryRange.to)
        else clearFailedRange(from, to)
        profile = mergeProfile(profile, rec2.profile)
        const dlines = Array.isArray(chunk.dlines) ? chunk.dlines : []
        const dseqs = Array.isArray(chunk.dseqs) ? chunk.dseqs : []
        for (let k = 0; k < rec2.items.length; k++) {
          const it = rec2.items[k]
          const matched = matchBestDialogLine(it, dlines, 0)
          const srcSeq = matched ? matched.line.seq : (dseqs.length ? dseqs[Math.min(k, dseqs.length - 1)] : undefined)
          const e = { time: it.time, type: it.type, topic: '', text: it.text, ...(Number.isInteger(srcSeq) ? { fromSeq: srcSeq } : {}) }
          entries.push(e)
          lines.push(renderEntryLine(e))
        }
        added += rec2.items.length
      }
      // 仅对正常新段推进 lastSeq；若本段触发余额不足/熔断，先把占位落盘与 failedRanges 存好再停
      if (!chunk._retryRange && !abortedHere) {
        lastSeq = Math.max(lastSeq, ...chunk.seqs)
      }
      if (lines.length) {
        await ensureSkeleton(filePath, title, profile)   // 没有本子的话先立骨架
        await fs.appendFile(filePath, lines.join('\n') + '\n', 'utf8')  // 只追加，旧内容一个字节不动
      }
      // 每段都存进度：崩了下次从这里续
      await saveProgress()
      state.lastDiag = {
        sid, at: new Date().toISOString(), reason: 'recording',
        progress: `${chunks.filter((c) => Math.max(...c.seqs) <= lastSeq).length}/${chunks.length}`,
        added, chunkFails,
      }
      await saveState(dir, state)
      if (abortedHere) break
    }
    calls = io.calls

    // ── ② 合并：「新条目 + 检索挑出的旧条目」分批打主题 ────────────
    // ⭐ 本次改动在这里：旧条目由 retrieval.js 的混合检索挑（内容相关分
    // + 新鲜度分），不再是滑窗关键词计数。参数来自插件配置 config.relational
    // （面板改的就是那份，saveState 时已合并过 pending）。
    let mergeDiag = null
    let payloadSize = 0
    let batches = 0
    const touchedTopics = new Set()
    const left = opts.budget === undefined ? Infinity : Math.max(0, opts.budget - io.calls)
    const newOnes = entries.filter((e) => !e.topic)
    // 0.2.3 跨本参考（②a 填充，② 与 ②b 共用）：其他本子里同主题的只读条目
    // + 已确认的跨本别名。没有归纳层 / 读不到时保持空，全程静默降级。
    let crossRefs = []
    let crossAliasHints = []
    if (newOnes.length && left > 0) {
      try {
        const relParams = relParamsOf(config)
        // ⭐ 本次改动：旧条目由 retrieval.js 的混合检索挑（内容相关分 + 新鲜度分），
        // 不再是滑窗关键词计数。参数来自插件配置（设置 → 记忆 改的那份，
        // 参数真值在插件配置里。
        const { picked, topics, scores } = pickRelated(
          entries.filter((e) => e.topic),      // 只拿有主题的旧条目
          newOnes,
          relParams,
          Date.now(),
        )
    runtime.phase = 'merging'; runtime.phaseSince = Date.now()

        // 合并不需要碎主题：它们只服务「并筐」，而并筐那一步会独立再取一次。
        // 不剔除的话每轮多带 150+ 条与本轮内容无关的旧记忆（实测占 payload 八成）。
        const _tc = new Map()
        for (const e of entries) if (e.topic) _tc.set(e.topic, (_tc.get(e.topic) || 0) + 1)
        const _smallNames = new Set()
        for (const [t, n] of _tc) if (n <= config.smallTopicMax) _smallNames.add(t)
        const pickedForMerge = picked.filter((e) => !_smallNames.has(e.topic))

        // ── ②a 跨本参考区（0.2.3 内部修「散主题查不全」）─────────────
        // 50 题实验里错最多的不是记少了，是同一件事散在不同对话、各本
        // 只 1~2 条——旧检索只在本本子里挑，跨本部分永远看不见。
        // 内部修法（不靠外部索引表）：把「其他本子里同主题（含已确认
        // 别名）的条目」直接带进合并 prompt 的只读参考区。
        //   · 0 模型：归纳层启动/每日刷出的 .index.json 已存好别名映射
        //   · 每个选中主题取其他本里该主题按时间序最后 crossCarryMax 条
        //     （旧说法会被改口，要的是最新的）
        //   · 参考区只读：不在可编号的【条目】区，模型 assign/drop/rewrite
        //     改不到（本体不可变不破）
        //   · 参考范围 = 本轮模型看得见的全部主题：选中主题 ∪ 被带走的
        //     旧条目主题（含碎主题整组带走的散主题——「工具调用」每本 1 条，
        //     靠 selected topics 永远进不来，必须从带出条目里补）
        //   · crossCarryMax 是总量上限，按规范名均分，canon 多时每个少带几条
        //   · 附带把「已确认的跨本别名」提示给合并模型，让它顺手把
        //     新条目归到规范名下（跨本主题名从此向规范名收敛）
        const selectedNames = new Set(topics)
        for (const e of picked) if (e.topic) selectedNames.add(e.topic)   // 用 picked（含碎主题整组带走的），不用 pickedForMerge
        for (const e of newOnes) if (e.topic) selectedNames.add(e.topic)
        try {
          const distillRoot = path.join((await collectDirsWithState())[0] || dir, '归纳')
          const di = JSON.parse((await fs.readFile(path.join(distillRoot, '.index.json'), 'utf8')).replace(/^\uFEFF/, ''))
          const canonMap = new Map()
          for (const [alias, canon] of Object.entries(di.confirmed || {})) canonMap.set(alias, canon)
          const canonOf = (name) => {
            let cur = name
            for (let g = 0; g < 10 && canonMap.has(cur); g++) cur = canonMap.get(cur)
            return cur
          }
          const canonSet = new Set([...selectedNames].map(canonOf).filter((c, i, arr) => arr.indexOf(c) === i))
          // 别名提示：只提示已确认的（0 模型成本）
          const hintPairs = new Map()
          for (const [alias, canon] of canonMap) {
            if (canonSet.has(canon)) hintPairs.set(alias, canon)
          }
          crossAliasHints = [...hintPairs].map(([a, c]) => `${a} → ${c}`)
          // 其他本子里同主题的条目（含被确认折叠到同一规范名的）
          const myKeys = new Set(entries.map((e) => `${e.time}|${e.type}|${e.text}`))
          // 总量上限是 crossCarryMax（参数量名实义：一次带进来的参考条目总数），
          // 按规范名均分——canon 多时每个少带几条，保证 prompt 体量有界
          const perCanon = canonSet.size ? Math.max(1, Math.ceil((relParams.crossCarryMax ?? 40) / canonSet.size)) : 0
          if (perCanon === 0) { crossRefs = []; crossAliasHints = []; }
          else {
            const other = []
            for (const d of await collectDirsWithState()) {
              const st = await loadState(d)
              for (const [nbSid, nb] of Object.entries(st.notebooks)) {
                if (!nb?.folder || nb.hidden === true) continue
                const isMine = (d === dir && nbSid === sid)
                const nbMd = await fs.readFile(path.join(d, nb.folder, '记忆.md'), 'utf8').catch(() => '')
                for (const e of parseNotebook(nbMd).entries) {
                  if (!e.topic) continue
                  if (canonSet.has(canonOf(e.topic)) && !myKeys.has(`${e.time}|${e.type}|${e.text}`) && !isMine) {
                    other.push({ ...e, _from: nb.folder })
                  }
                }
              }
            }
            crossRefs = []
            for (const c of canonSet) {
              const list = other.filter((e) => canonOf(e.topic) === c)
                .sort((a, b) => String(a.time).localeCompare(String(b.time)))
              for (const e of list.slice(-perCanon)) crossRefs.push(e)
            }
          }
          if (crossRefs.length || crossAliasHints.length) {
            state.lastDiag = { ...(state.lastDiag || {}), sid, at: new Date().toISOString(), reason: 'crossref', cross: { refs: crossRefs.length, aliases: crossAliasHints.length } }
          }
        } catch { /* 没有归纳层 / 读不到 → 静默降级，不带参考区 */ }

        // 以新条目为中心拆小批：每批最多 6 条新 + ≤16 条最相关旧条目（总计 ≤22 条），
        // 防止单批塞 60+ 条导致推理模型过度思考撞死 12k 上限；多批走 2 路并发提速。
        const oldEntriesAll = entries.filter((e) => e.topic)
        const newBatchSize = Math.max(1, Math.min(6, config.assignBatch || 6))
        const newBatches = []
        for (let i = 0; i < newOnes.length; i += newBatchSize) {
          const nb = newOnes.slice(i, i + newBatchSize)
          const oldCap = Math.min(relParams.relatedOldMax, 16)
          let batchOld
          if (newOnes.length <= newBatchSize) {
            batchOld = dedupePick(pickedForMerge).slice(0, oldCap)
          } else {
            const sub = pickRelated(oldEntriesAll, nb, { ...relParams, relatedOldMax: oldCap }, Date.now())
            batchOld = dedupePick(sub.picked.filter((e) => !_smallNames.has(e.topic))).slice(0, oldCap)
          }
          newBatches.push({ batch: [...batchOld, ...nb], newCount: nb.length, batchNo: newBatches.length + 1 })
        }
        payloadSize = newBatches.reduce((sum, b) => sum + b.batch.length, 0)
        let assignedTotal = 0
        let changedAny = false
        let batchFails = 0
        let mergeFails = 0          // 合并阶段：连续几批失败
        const deferred = []          // 失败的批次攒到这里，本轮末尾再试一次
        const MERGE_CONCURRENCY = 2
        let doneBatches = 0
        for (let bi = 0; bi < newBatches.length && !runtime.quotaAbort && !runtime.hardAbort; bi += MERGE_CONCURRENCY) {
          const restBudget = opts.budget === undefined ? Infinity : Math.max(0, opts.budget - io.calls)
          if (restBudget <= 0) break
          const waveSize = Math.min(MERGE_CONCURRENCY, newBatches.length - bi, restBudget)
          const wave = newBatches.slice(bi, bi + waveSize)
          const allTopicNames = [...new Set(entries.map((e) => e.topic).filter(Boolean))]
          const settled = await Promise.allSettled(
            wave.map((item) => {
              const topicNames = prefilterTopicNames(allTopicNames, item.batch, entries, 100)
              return askAssign(ctx, routeMerge, title, item.batch, topicNames, crossRefs, crossAliasHints)
            }),
          )
          calls = io.calls
          for (let wi = 0; wi < wave.length; wi++) {
            const item = wave[wi]
            const res = settled[wi]
            doneBatches++
            if (res.status === 'fulfilled' && res.value) {
              const plan = res.value
              mergeFails = 0
              batches++
              assignedTotal += (plan?.assign || []).length
              for (const a of Array.isArray(plan?.assign) ? plan.assign : []) {
                const t = String(a?.topic || '').trim()
                if (t) touchedTopics.add(t)
              }
              const applied = applyPlan(entries, item.batch, plan)
              entries = applied.entries
              if (applied.changed) { changedAny = true; merged = true }
            } else if (res.status === 'rejected') {
              const error = res.reason
              if (error?.quota || isQuotaError(error)) { runtime.quotaAbort = String(error?.message || error); break }
              deferred.push({ batch: item.batch, startNo: item.batchNo, endNo: item.batchNo, why: String(error?.message || error).slice(0, 100) })
              runtime.lastError = `合并第 ${item.batchNo} 批失败，攒到末尾重试：${String(error?.message || error).slice(0, 100)}`
              if (++mergeFails >= 6) { runtime.lastError = `连续 ${mergeFails} 批失败，提前转入末尾重试`; break }
            }
          }
          // 每波一次心跳：卡住时能从 lastDiag 看出停在哪一批
          state.lastDiag = {
            sid, at: new Date().toISOString(), reason: 'merging',
            progress: `${doneBatches}/${newBatches.length}`,
            merge: { payload: payloadSize, batches, batchFails, assigns: assignedTotal, changed: changedAny },
          }
          await saveState(dir, state)
        }

        // ── 末尾重试：主循环跑完之后，把攒下的批次再试一次（等这段几秒到几分钟，网络常已恢复）──
        if (deferred.length && !runtime.quotaAbort && !runtime.hardAbort) {
          await new Promise((r) => setTimeout(r, 4000))   // 给网络一口气的时间
          let retryFails = 0
          for (const d of deferred) {
            if (runtime.quotaAbort) break
            if (opts.budget !== undefined && io.calls >= opts.budget) break
            try {
              io.transientRetries = (io.transientRetries || 0) + 1
              const allTopicNames = [...new Set(entries.map((e) => e.topic).filter(Boolean))]
              const topicNames = prefilterTopicNames(allTopicNames, d.batch, entries, 100)
              const plan2 = await askAssign(ctx, routeMerge, title, d.batch, topicNames, crossRefs, crossAliasHints)
              calls = io.calls
              if (plan2) {
                batches++
                assignedTotal += (plan2?.assign || []).length
                const applied2 = applyPlan(entries, d.batch, plan2)
                entries = applied2.entries
                if (applied2.changed) { changedAny = true; merged = true }
              }
            } catch (error) {
              if (error?.quota || isQuotaError(error)) { runtime.quotaAbort = String(error?.message || error); break }
              // 重试还是不行：这才写占位（这批确实归不上了）
              batchFails++
              entries.push({
                time: fmtTime(Date.now()),
                type: '事实',
                topic: '',
                text: `⚠️ 合并没做完（第 ${d.startNo}~${d.endNo} 批，重试后仍失败）：${String(error?.message || error).slice(0, 80)}`,
              })
              runtime.lastError = `合并批 ${d.startNo}~${d.endNo} 重试后仍失败：${String(error?.message || error).slice(0, 100)}`
              if (++retryFails >= 3) { runtime.hardAbort = `合并重试连续 ${retryFails} 批失败，已中止`; break }
            }
            state.lastDiag = {
              sid, at: new Date().toISOString(), reason: 'merging',
              progress: `${newBatches.length}/${newBatches.length}`,
              merge: { payload: payloadSize, batches, batchFails, deferred: deferred.length, assigns: assignedTotal, changed: changedAny },
            }
            await saveState(dir, state)
          }
        } else if (deferred.length && runtime.hardAbort) {
          // 已经熔断了：攒下的批次直接记成占位，别让它们无声消失
          for (const d of deferred) {
            batchFails++
            entries.push({
              time: fmtTime(Date.now()),
              type: '事实',
              topic: '',
              text: `⚠️ 合并没做完（第 ${d.startNo}~${d.endNo} 批，整场已中止）：${d.why}`,
            })
          }
        }

          mergeDiag = {
            payload: payloadSize, batches, batchFails, assigns: assignedTotal, changed: changedAny,
            // 诊断：检索挑了哪些主题 / 新条目最后落在哪些主题（「检索对准率」用）
            selected: Array.isArray(topics) ? topics : [],
            newTopics: [...new Set(newOnes.map((e) => e.topic).filter(Boolean))],
          }
        // ⭐ 检索透明度：把这次挑旧条目的算法、命中主题、条目得分写进诊断。
        // 面板「检索透明度」区读的就是这里（state.lastDiag.relational）。
        state.lastDiag = {
          ...(state.lastDiag || {}),
          sid, at: new Date().toISOString(),
          relational: {
            algorithm: relParams.algorithm,
            topics,
            topScores: topScores(scores, 8, picked),
          },
        }
        await saveState(dir, state)
      } catch (error) {
        // 合并失败不能吞：条目已经记下了（① 落盘过），只是没打上主题，
        // 下次再归。错误落盘到 state.lastError。
        const msg = `合并没做完（条目已经记下）：${String(error?.message || error)}`
        runtime.lastError = msg
        mergeDiag = { payload: payloadSize, batches, error: msg }
        state.lastError = msg
        await saveState(dir, state)
      }
    }

    runtime.phase = 'bucketing'; runtime.phaseSince = Date.now()
    // ── ②b 并筐：碎主题（≤2 条）集合发生变化时才问「哪些讲同一件事」，没变直接跳过 ──
    let lastSmallSig = entry?.lastSmallSig || ''
    try {
      const smallInfo = calcSmallSig(entries)
      const smallDirty = smallInfo.smallTopics >= 2 && smallInfo.sig !== lastSmallSig
      if (!runtime.quotaAbort && !runtime.hardAbort && smallDirty && (opts.budget === undefined || io.calls < opts.budget)) {
        const batch = smallInfo.small.slice(0, config.smallMergeMax)
        const plan = await askMergeSmall(ctx, routeMerge, batch, crossAliasHints)
        calls = io.calls
        if (applySplit(batch, plan)) {
          merged = true
          for (const g of Array.isArray(plan?.groups) ? plan.groups : []) {
            const t = String(g?.topic || '').trim()
            if (t) touchedTopics.add(t)
          }
        }
        lastSmallSig = calcSmallSig(entries).sig
        mergeDiag = { ...(mergeDiag || {}), small: { topics: smallInfo.smallTopics, entries: batch.length } }
        state.lastDiag = { ...(state.lastDiag || {}), sid, at: new Date().toISOString(), reason: 'merging', progress: '合并小主题', merge: mergeDiag }
        await saveState(dir, state)
      }
    } catch (error) {
      const msg = `合并小主题没做完：${String(error?.message || error)}`
      runtime.lastError = msg
      state.lastError = msg
      await saveState(dir, state)
    }

    runtime.phase = 'splitting'; runtime.phaseSince = Date.now()
    // ── ③ 拆筐：仅对本轮有新条目落入且 > maxTopicEntries 的大主题拆分，最多三轮 ──
    for (let guard = 0; guard < 3; guard++) {
      if (runtime.quotaAbort || runtime.hardAbort) break   // 已中止：不再拆
      const counts = new Map()
      for (const e of entries) if (e.topic) counts.set(e.topic, (counts.get(e.topic) || 0) + 1)
      const big = [...counts.entries()].find(([t, n]) => n > config.maxTopicEntries && touchedTopics.has(t))
      if (!big) break
      const [name] = big
      const subs = entries.filter((e) => e.topic === name)
      const rest = opts.budget === undefined ? Infinity : Math.max(0, opts.budget - io.calls)
      if (rest <= 0) break
      try {
        const plan = await askSplitTopic(ctx, routeMerge, name, subs)
        calls = io.calls
        if (!applySplit(subs, plan)) break
        merged = true
      } catch (error) {
        runtime.lastError = `拆主题没做完（${name}）：${String(error?.message || error)}`
        break
      }
    }

    // ── ④ 落盘：合并阶段才整本重写，原子（.tmp + rename） ─────────
    const exists = await fs.stat(filePath).then(() => true).catch(() => false)
    const viewPath = path.join(folderPath, '主题视图.md')
    const viewExists = await fs.stat(viewPath).then(() => true).catch(() => false)
    const profileChanged = JSON.stringify(profile) !== profileBefore
    if (merged || profileChanged || !exists || !viewExists) {
      md = renderNotebook(title, profile, entries)
      await fs.mkdir(folderPath, { recursive: true })
      await writeAtomic(filePath, md)
      // 派生视图：同一主题的条目聚成一块（读者按主题读时不必跨全文件）。
      // 实测：读全一个主题原本要跨 5 万字（稀释 51 倍），聚块后约 1 千字。
      await writeAtomic(viewPath, renderTopicView(title, entries))
    }
    state.notebooks[sid] = {
      ...(state.notebooks[sid] || {}),
      folder, title, lastSeq, lastToolSeq, profile,
      ...(lastSmallSig ? { lastSmallSig } : {}),
      ...(failedRanges.length ? { failedRanges } : {}),
      updatedAt: new Date().toISOString(),
    }
    if (!failedRanges.length) delete state.notebooks[sid].failedRanges
    await saveState(dir, state)

    // 改名跟随：UI 里改了对话名，文件夹跟着改
    if (entry && desired !== folder) {
      try {
        await fs.rename(folderPath, path.join(dir, desired))
        folder = desired
        folderPath = path.join(dir, folder)
        filePath = path.join(folderPath, '记忆.md')
        state.notebooks[sid].folder = folder
        await saveState(dir, state)
      } catch { /* 改名失败不影响内容 */ }
    }

    await updateIndex(dir, state)
    state.lastError = runtime.quotaAbort
      ? `模型余额不足，已自动终止（已记 ${added} 条，剩下的下次再补）`
      : runtime.hardAbort
        ? `${runtime.hardAbort}（已记 ${added} 条，剩下的下次再补）`
        : (chunkFails > 0 || (mergeDiag?.batchFails || 0) > 0)
          ? `有 ${chunkFails} 段没记成、${mergeDiag?.batchFails || 0} 批没归上主题（已记 ${added} 条）。网络稳的时候再打一次 /memo 会补上`
          : null   // 干净跑完：清掉上次的错
    const n = parseNotebook(md).entries.length
    const wallMs = Date.now() - runStartMs
    state.lastDiag = { ...(state.lastDiag || {}), sid, folder, at: new Date().toISOString(), // 四档：余额中止 / 连续失败中止 / 有失败但跑完了 / 干净跑完。以前只要没中止就报 ok，失败被吞了
      reason: runtime.quotaAbort ? 'quota' : (runtime.hardAbort ? 'aborted' : ((chunkFails > 0 || (mergeDiag?.batchFails || 0) > 0) ? 'partial' : 'ok')), error: state.lastError || null, wallMs, readMs, total: all.length, afterSeq: events.length, chars: chunks.reduce((a, c) => a + c.text.length, 0), calls, entries: n, reads: readCount, added, merged, merge: mergeDiag,
      summary: state.notebooks?.[sid]?.profile || null,
      trigger: opts.trigger || 'auto',
      model: { provider: io.provider, model: io.model },
      io: { routeSource: io.routeSource || 'unknown', provider: io.provider, model: io.model, calls: io.calls, ms: io.ms, outChars: io.outChars, inTok: io.inTok, outTok: io.outTok, think: io.think, retries: io.transientRetries || 0, jev: io.jev || 0, log: io.log } }
    runtime.lastDiag = state.lastDiag
    await saveState(dir, state)
    if (added > 0 || merged) {
      await appendRunHistory(dir, {
        at: state.lastDiag.at,
        sid,
        folder,
        title,
        trigger: opts.trigger || 'auto',
        reason: state.lastDiag.reason,
        added,
        entries: n,
        what: profile?.what || '',
        keywords: Array.isArray(profile?.keywords) ? profile.keywords : [],
        topics: [...new Set((mergeDiag?.newTopics || []).filter(Boolean))],
        wallMs,
      })
    }
    return { calls, entries: n, diag: state.lastDiag }
  }

  // ══ §7 模型调用 ═════════════════════════════════════════════════

  // 两件不同的活可以各配一个模型；空着就跟当前对话一致
  // ── 仪表（0.2.5 补）：本轮用了哪个模型、调了几次、花了多久、吐出多少字 ──
  const io = { provider: '', model: '', calls: 0, ms: 0, outChars: 0, inTok: 0, outTok: 0, think: 0, stage: '', log: [], transientRetries: 0, jev: 0 }
  const ioReset = () => { io.transientRetries = 0; io.calls = 0; io.ms = 0; io.outChars = 0; io.inTok = 0; io.outTok = 0; io.retries = 0; io.think = 0; io.log = []; io.jev = 0 }   // 0.3.4：io.jev 也清零，否则跨本子跑归纳时 lastDiag 里是累计值

// 从 DSH 宿主发现用户已配置的 Provider + Model 列表，按「是否 Flash / 轻量快模型」打分排序。
// 纯本地、防御式探测：无论宿主版本暴露哪种字段，都不会抛错；探测不到时优雅退回空数组。
function scoreFlashModel(provider, model) {
  const p = String(provider || '').toLowerCase()
  const m = String(model || '').toLowerCase()
  const isOfficialDs = p === 'deepseek-official' || p === 'deepseek-account'
  const isDomestic = isOfficialDs || /deepseek|zhipu|glm|qwen|dashscope|bailian|moonshot|kimi|volc|doubao|ark|siliconflow|minimax|stepfun|baichuan|hunyuan|spark/.test(p + ' ' + m)
  let score = 0
  if (isOfficialDs && /flash/.test(m)) {
    score += 120
    if (p === 'deepseek-official') score += 10
    // 若官方同时存在带版本号/日期的 flash（如 1214flash / v4.2-flash），略加权以自动跟进最新版
    const dateTag = m.match(/(?:^|[-_.])(\d{4})(?:[-_.]|$)/)
    if (dateTag) score += 2
  } else if (/flash/.test(m)) {
    score += isDomestic ? 95 : 70
  } else if (/mini|haiku|lite|fast|nano|turbo|small|air/.test(m)) {
    score += isDomestic ? 75 : 55
  } else if (/deepseek[-_.]?chat|gpt-4o\b|gpt-4\.1\b|qwen.*plus|sonnet/.test(m)) {
    score += isDomestic ? 40 : 30
  } else {
    score += isDomestic ? 20 : 15
  }
  if (/reasoner|\br1\b|\bo1\b|\bo3\b|thinking|opus|pro-exp/.test(m)) score -= 80
  return score
}

const HOST_MODELS_CACHE_TTL_MS = 5 * 60 * 1000
let hostModelsCache = { at: 0, list: [] }

async function ensureHostModels(ctx, opts = {}) {
  const now = Date.now()
  if (!opts.force && hostModelsCache.list.length > 0 && (now - hostModelsCache.at) < HOST_MODELS_CACHE_TTL_MS) {
    return hostModelsCache.list
  }
  const list = await discoverHostModels(ctx)
  hostModelsCache = { at: now, list }
  return list
}

function pickAutoAlignedModel(hostModels) {
  if (Array.isArray(hostModels) && hostModels.length > 0) {
    const top = hostModels[0]
    return { provider: top.provider, model: top.model, isFlash: !!top.isFlash }
  }
  return { provider: PINNED_PROVIDER, model: PINNED_MODEL, isFlash: true }
}

async function discoverHostModels(ctx) {
  const found = new Map()
  const add = (provider, model) => {
    const p = String(provider || '').trim()
    const m = String(model || '').trim()
    if (!p || !m) return
    const key = `${p}::${m}`
    if (found.has(key)) return
    const score = scoreFlashModel(p, m)
    found.set(key, { provider: p, model: m, score, isFlash: score >= 60 })
  }
  const seen = new WeakSet()
  const scanObj = (obj, depth = 0) => {
    if (!obj || typeof obj !== 'object' || depth > 5 || seen.has(obj)) return
    seen.add(obj)
    if (Array.isArray(obj)) {
      for (const item of obj) scanObj(item, depth + 1)
      return
    }
    if (typeof obj.provider === 'string' && typeof obj.model === 'string') {
      add(obj.provider, obj.model)
    }
    if (typeof obj.providerId === 'string' && typeof obj.modelId === 'string') {
      add(obj.providerId, obj.modelId)
    }
    if (typeof obj.id === 'string' && Array.isArray(obj.models)) {
      for (const m of obj.models) {
        if (typeof m === 'string') add(obj.id, m)
        else if (m && typeof m === 'object') add(obj.id, m.id || m.name || m.model)
      }
    }
    // 形如 { providers: { "deepseek-official": { models: [...] }, ... } }
    if (obj.providers && typeof obj.providers === 'object' && !Array.isArray(obj.providers)) {
      for (const [pid, pval] of Object.entries(obj.providers)) {
        if (!pval || typeof pval !== 'object') continue
        if (pval.enabled === false) continue
        if (Array.isArray(pval.models)) {
          for (const m of pval.models) {
            if (typeof m === 'string') add(pid, m)
            else if (m && typeof m === 'object' && m.enabled !== false) add(pid, m.id || m.name || m.model)
          }
        } else if (pval.models && typeof pval.models === 'object') {
          for (const [mid, mval] of Object.entries(pval.models)) {
            if (mval && typeof mval === 'object' && mval.enabled === false) continue
            add(pid, mid)
          }
        }
        if (typeof pval.defaultModel === 'string') add(pid, pval.defaultModel)
        if (typeof pval.model === 'string') add(pid, pval.model)
      }
    }
    for (const [k, v] of Object.entries(obj)) {
      if (k === 'providers' || k === 'schema' || k === 'memo') continue
      if (v && typeof v === 'object') scanObj(v, depth + 1)
    }
  }

  // 1) 通过 DSH 官方 ctx.llm API：先拿已注册 provider 列表，再逐个 await listModels(provider)
  //    严禁无参调用 llm.listModels()（在 dsh-llm 里会返回 rejected Promise 导致进程崩溃！）
  try {
    let llm = typeof ctx?.get === 'function' ? ctx.get('llm') : undefined
    if (!llm) { try { llm = ctx?.llm } catch { llm = undefined } }
    if (llm) {
      const providerIds = new Set()
      if (typeof llm.listProviders === 'function') {
        const res = await Promise.resolve().then(() => llm.listProviders()).catch(() => null)
        if (Array.isArray(res)) {
          for (const item of res) {
            const pid = typeof item === 'string' ? item : (item?.id || item?.provider || item?.name || '')
            if (pid) providerIds.add(String(pid).trim())
          }
        } else if (res && typeof res === 'object') {
          for (const k of Object.keys(res)) providerIds.add(k)
          scanObj({ providers: res })
        }
      }
      if (llm.providers && typeof llm.providers === 'object') {
        if (llm.providers instanceof Map) {
          for (const k of llm.providers.keys()) providerIds.add(String(k))
        } else {
          for (const k of Object.keys(llm.providers)) providerIds.add(k)
          scanObj({ providers: llm.providers })
        }
      }
      if (typeof llm.listModels === 'function' && providerIds.size > 0) {
        for (const pid of providerIds) {
          const models = await Promise.resolve().then(() => llm.listModels(pid)).catch(() => null)
          if (Array.isArray(models)) {
            for (const m of models) {
              if (typeof m === 'string') add(pid, m)
              else if (m && typeof m === 'object') add(m.provider || pid, m.id || m.model || m.name)
            }
          }
        }
      }
    }
  } catch { /* ignore */ }

  // 2) 兜底扫描 settings 描述器里的模型配置（兼容不提供 listProviders 的宿主或离线测试）
  try {
    const svc = ctx?.get?.('settings')
    const descs = svc?.describe?.({ redactSecrets: true }) || []
    for (const d of descs) {
      if (!d || d.ns === 'memo' || String(d.ns || '').endsWith(':memo')) continue
      scanObj(d.value ?? d.values ?? d.data ?? d.config ?? d, 0)
    }
  } catch { /* ignore */ }

  return [...found.values()].sort((a, b) => b.score - a.score)
}

function resolveRoute(ctx, config, stage = 'record', hostModelsArg = null) {
  const hostModels = Array.isArray(hostModelsArg) ? hostModelsArg : hostModelsCache.list
  const stageModel = String(stage === 'merge' ? (config.mergeModel || '') : (config.recordModel || '')).trim()
  const cfgProvider = String(config.provider || '').trim()
  const cfgModel = String(stageModel || config.model || '').trim()
  const auto = pickAutoAlignedModel(hostModels)

  let provider = ''
  let model = ''
  let source = 'auto-aligned'

  if (cfgProvider && cfgModel) {
    // 若宿主模型清单已加载，核对用户之前选的模型是否还在 DSH 里；若官方下线/改名导致不存在，自动平滑对齐
    const stillExists = !hostModels.length || hostModels.some((h) => h.provider === cfgProvider && h.model === cfgModel)
    if (stillExists) {
      provider = cfgProvider
      model = cfgModel
      source = 'config'
    } else {
      provider = auto.provider
      model = auto.model
      source = 'auto-fallback'
    }
  } else {
    provider = auto.provider
    model = auto.model
    source = hostModels.length ? 'auto-aligned' : 'pinned-default'
  }

  io.provider = provider
  io.model = model
  io.routeSource = source
  return { provider, model, source, isFlash: scoreFlashModel(provider, model) >= 60 }
}

  // 各阶段输出额度（思考 token 也计入上限）：合并/并筐/拆筐给 12000，记录给 6000，被截断重试放宽到 20000
  const MERGE_BUDGET = 12000
  const RETRY_BUDGET = 20000
  function maxTokensForStage(stage, attempt = 1) {
    if (attempt > 1) return RETRY_BUDGET     // 第一次被截断 → 第二次放宽，宁可慢也别丢
    if (stage === 'assign' || stage === 'bucket' || stage === 'split') return MERGE_BUDGET
    return 6000
  }

// 抖动类失败：值得退避重试。宿主给的机器码优先，文本兜底。
const TRANSIENT_CODES = new Set(['TRANSPORT', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'EMPTY_RESPONSE'])
function isTransientFailure(r) {
  if (!r) return false
  if (TRANSIENT_CODES.has(String(r.code || '').toUpperCase())) return true
  return /transport failed|fetch failed|econnreset|socket hang up|etimedout|network|超时|连接/i.test(String(r.why || ''))
}

async function callModel(ctx, route, system, user) {
  let lastWhy = ''
  // 两层重试：
  //   内层（attempt 1→2）：空输出、半截 JSON、被截断 —— 放大额度再来一次，这是我们自己的格式问题
  //   外层（round 0→2）：TRANSPORT / RATE_LIMIT / SERVER / TIMEOUT —— 网络或服务端抖动，退避重试
  // 宿主的 retry-policy 挂在 agent 的失败步上，我们直连 llm.stream 用不到它，只能自己来。
  for (let round = 0; round < 3; round++) {
    let transient = false
    for (let attempt = 1; attempt <= 2; attempt++) {
      const sys = attempt === 1
        ? system
        : `${system}\n\n【最后一次】立刻只输出 JSON，不要任何解释、不要思考过程。`
      const r = await callOnce(ctx, route, sys, user, maxTokensForStage(io.stage, attempt))
      if (r.ok) return r.obj
      if (r.quota) throw new QuotaAbort(r.why)   // 余额不足：不重试，直接往上抛，让整场停
      lastWhy = r.why
      if (isTransientFailure(r)) { transient = true; break }   // 交给外层退避，别再放大额度
      if (!r.empty && !r.badJson && !r.truncated) throw new Error(lastWhy)
    }
    if (!transient) break                 // 不是抖动，格式重试也用完了：直接失败
    if (round < 2) {
      io.retries = (io.retries || 0) + 1
      await new Promise((r) => setTimeout(r, 700 * (round + 1)))   // 0.7s → 1.4s
    }
  }
  throw new Error(lastWhy)
}

  // 余额/配额类错误：重试没用，而且继续跑只会把剩下每一段都烧成占位条目，所以整场停。
// 机器码优先（DSH 会给 ACCOUNT_QUOTA / QUOTA），文本兜底（不同厂商措辞不一样）。
const QUOTA_CODES = new Set(['QUOTA', 'ACCOUNT_QUOTA', 'INSUFFICIENT_QUOTA', 'BILLING'])
function isQuotaError(value) {
  const code = String(value?.code || value?.failure?.code || '').toUpperCase()
  if (QUOTA_CODES.has(code)) return true
  const msg = String(value?.message || value?.failure?.message || value || '')
  return /insufficient[\s_-]*(?:quota|balance|credits?)/i.test(msg)
    || /(?:quota|balance|credits?)[\s_-]*(?:exceeded|exhausted|depleted|reached)/i.test(msg)
    || /out[\s_-]+of[\s_-]+(?:credits?|budget)/i.test(msg)
    || /余额|欠费|额度不足|配额不足|额度用完/.test(msg)
}

class QuotaAbort extends Error {
  constructor(why) { super(why); this.name = 'QuotaAbort'; this.quota = true }
}

async function callOnce(ctx, route, system, user, maxTokens = 16000) {
    let out = ''
    let finishKind = ''
    let truncated = false
    const t0 = Date.now()
    const lIn = { v: 0 }, lOut = { v: 0 }, lThink = { v: 0 }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), config.callTimeoutMs)
    try {
      // 默认仅在合并/并筐/拆筐阶段关闭思考（mergeReasoning='off'），记录阶段保持默认不传（recordReasoning=''）以防漏事；
      // 若用户切到「全程关思考」则 recordReasoning='off'；切到「跟随模型默认」则两项皆为空、不传 reasoningEffort。
      const isRecord = io.stage === 'record'
      const rawEffort = isRecord ? config.recordReasoning : config.mergeReasoning
      const effort = String(rawEffort ?? (isRecord ? DEFAULTS.recordReasoning : DEFAULTS.mergeReasoning)).trim()
      const safeSystem = sanitizeUtf16(system)
      const safeUser = sanitizeUtf16(user)
      const stream = (getLlm(ctx)?.stream || (() => { throw new Error('宿主 llm 服务未就绪') })).call(getLlm(ctx), {
        provider: route.provider,
        model: route.model,
        system: safeSystem,
        messages: [{ role: 'user', content: [{ type: 'text', text: safeUser }] }],
        maxTokens,
        ...(effort ? { reasoningEffort: effort } : {}),
        temperature: 0.2,
        signal: controller.signal,
      })
      for await (const chunk of stream) {
        if (chunk.type === 'usage' && chunk.usage) {
          const u = chunk.usage
          const nIn = Number(u.inputTokens ?? u.promptTokens ?? 0) || 0
          io.inTok += nIn; lIn.v += nIn
          const nOut = Number(u.outputTokens ?? u.completionTokens ?? 0) || 0
          io.outTok += nOut; lOut.v += nOut
        } else if (chunk.type === 'reasoning-delta') { const n = String(chunk.text || '').length; io.think += n; lThink.v += n }
        else if (chunk.type === 'text-delta') out += chunk.text
        else if (chunk.type === 'finish') {
          finishKind = chunk.reason?.kind || ''
          if (/max|length|token/i.test(finishKind)) truncated = true
          if (finishKind === 'error' || finishKind === 'aborted') {
            const failure = chunk.reason?.failure
            const why = failure?.message || `模型返回 ${finishKind}`
            // 余额/配额类错误重试没用，继续跑只会把剩下每段都烧成占位条目 → 整场立刻停
            if (isQuotaError(failure)) throw new QuotaAbort(why)
            const err = new Error(why)
            if (failure?.code) err.code = failure.code
            throw err
          }
        }
      }
    } catch (error) {
      if (error?.quota || isQuotaError(error)) return { ok: false, empty: false, quota: true, why: String(error?.message || error) }
      if (controller.signal.aborted) return { ok: false, empty: false, why: `模型调用超时（${Math.round(config.callTimeoutMs / 1000)} 秒）` }
      // 带上机器码：上层据此判断这个错值不值得退避重试（TRANSPORT / RATE_LIMIT / SERVER / TIMEOUT）
      return { ok: false, empty: false, why: String(error?.message || error), code: String(error?.code || '') }
    } finally {
      clearTimeout(timer)
        const spent = Date.now() - t0
        io.calls++
        io.ms += spent
        io.outChars += out.length
        if (io.log.length < 60) io.log.push({ stage: io.stage || '?', ms: spent, inTok: lIn.v, outTok: lOut.v, think: lThink.v, chars: out.length })
    }
    const parsed = parseJsonObject(out)
    if (parsed.ok) return { ok: true, obj: parsed.obj }
    if (!out.trim()) {
      return { ok: false, empty: true, truncated, why: `模型没有输出正文（结束原因：${finishKind || '未知'}），可能思考把额度用完了` }
    }
    const head = out.slice(0, 120).replace(/\s+/g, ' ')
    const tail = out.slice(-200).replace(/\s+/g, ' ')
    return { ok: false, empty: false, badJson: true, truncated, why: `模型返回的不是合法 JSON（长度 ${out.length}）｜头：${head}｜尾：${tail}` }
  }

  // ① 记录提示词：一段事件 → 一条条小记忆，不分类（分类是下一步的事）
  async function askRecord(ctx, route, title, profile, chunkText) {
    const system = [
      '你在给一场对话做记忆。给你一段新的对话事件，逐条记下值得记住的事。',
      '规则：',
      '本次是普通口径：工程和生活都收，按下面通用规则。',
      '1 一条一句话：发生了什么 / 定了什么 / 想清楚了什么。能独立看懂，不靠上下文。',
      '2 时间用事件里给的 [YYYY-MM-DD HH:MM]，一律照抄，不许自己编，不许写「今天」。',
      '3 type 只能是三种：决定 / 事实 / 认知。',
      '   决定 = 改主意、不要、必须、先放放；事实 = 发生了什么；认知 = 想清楚了什么、判断变成什么。',
      '4 生活里的事也算事实：学会骑自行车、家里的事、换了设备——不要因为是闲聊就漏掉。',
      '5 不记：寒暄、纯确认、复述、文件路径和参数值这类查得到的东西。拿不准的偏向记。',
      '6 不记助手自己的过程与计划：我正在做什么、我下一步要查什么——这些不是"发生的事"。',
      '7 不要分类，不要起主题名——那是下一步的事。',
      '8 只输出 JSON，不要解释、不要代码围栏：',
      '{"profile":{"what":"这一场在做什么（一句话）","where":"东西在哪（路径/包名）","keywords":["别人可能用来搜的词"]},',
      ' "items":[{"time":"2026-10-27 16:40","type":"事实","text":"学会骑自行车"}]}',
      '9 这一段没有值得记的就输出 {"items":[]}，profile 照常给。',
    ].join('\n')

    const user = [
      `【对话名】${title}`, '',
      '【现有名片】', profile ? JSON.stringify(profile) : '（还没有）', '',
      '【新增事件】', chunkText.text,
    ].join('\n')

    io.stage = 'record'
    const obj = await callModel(ctx, route, system, user)
    const items = []
    for (const raw of Array.isArray(obj.items) ? obj.items : []) {
      const time = String(raw?.time || '').trim()
      const type = String(raw?.type || '').trim()
      const text = String(raw?.text || '').trim()
      if (!time || !text) continue
      if (!['决定', '事实', '认知'].includes(type)) continue
      items.push({ time, type, text })
    }
    return { items, profile: normalizeProfile(obj.profile) }
  }

  // ② 合并提示词：给「新条目 + 挑出来的旧条目」打主题、处理改口
  // crossRefs / crossAliasHints（0.2.3）：其他本子里同主题的只读参考条目
  // 与已确认的跨本别名。参考区只读——不编号、不进入可被 assign/drop/
  // rewrite 的【条目】区，模型只能「看见」不能「改」（本体不可变不破）。
  async function askAssign(ctx, route, title, payload, topicNames, crossRefs = [], crossAliasHints = []) {
    const system = [
      '你在整理一场对话的记忆账本。下面给你：已有主题清单、几个相关主题的旧条目、这次新记的条目。',
      '规则：',
      '1 新条目（后面那些没有主题的）必须全部打上主题：能从已有主题里选的就用原名；确实是新事，再起新名字。',
      '2 旧条目只改需要改的：同一件事后来说法变了，保留最新那条（并把旧的时间并进它），',
      '  旧的**不要删**——用 supersede 标成「已被取代」，让读的人知道哪条还有效；',
      '  只有完全重复、没有任何独有信息的旧条目才用 drop 删掉。',
      '3 没列在下面的条目一律不管，不要提它们。',
      '4 主题名必须是名词短语，优先用用户原话缩写，不要自己造词。',
      '5 "还没重跑""查三件事""跑通了"这类过程和计划不是主题；单条讲一件生活事实的，就让它自己成主题。',
      '6 主题名必须罩得住组里每一条；有一条不合就另起，不许硬塞。',
      '7 只有 1~2 条的主题，如果和另一个主题讲的是同一件事，就把它并进去；确实独立的事该留就留，不许凑数硬并。',
      '8 参考条目（其他对话里的）只用于判断主题名和一致性：同一件事在其他对话里也聊过时，优先沿用已确认的统一主题名（见别名表），不要自起新名。',
      '9 只输出 JSON，不要解释、不要代码围栏：',
      '{"assign":[{"n":3,"topic":"记忆插件"}],"drop":[7],"supersede":[{"n":2,"by":5}],"rewrite":[{"n":5,"text":"换回机械键盘了","time":"2026-11-02 10:00"}]}',
      '10 n 是【条目】列表的序号，从 1 开始；【参考】区没有序号、不可改。',
      '11 supersede 里的 n 是被取代的旧条目、by 是取代它的新条目；旧条目会保留但标成「已被取代」。',
      '12 带 [失效:…] 的条目是已被取代的历史说法：不要再对它们 rewrite / supersede，也不要拿它们当依据去改别的条目；现行说法一律以未标记的为准。',
    ].join('\n')

    const lines = payload.map((e, i) => {
      // 带上状态：不带的话模型看不见「已失效」，会拿旧说法当依据、甚至去改写它
      const tags = `[${e.type}]` + (e.topic ? `[${e.topic}]` : '') + (e.status ? `[${e.status}]` : '')
      return `${i + 1}. [${e.time}]${tags} ${e.text}`
    })
    const parts = [
      `【对话名】${title}`, '',
      '【已有主题】', topicNames.length ? topicNames.join(' / ') : '（还没有主题）', '',
      '【条目】', ...lines,
    ]
    if (crossRefs.length) {
      parts.push('', '【参考：其他对话里同主题的旧条目（只读，不可改，仅用于主题命名与一致性判断）】')
      for (const e of crossRefs) parts.push(`  - [${e.time}]（${e._from}）[${e.type}][${e.topic}] ${e.text}`)
    }
    if (crossAliasHints.length) {
      parts.push('', '【已确认的跨对话别名（同一件事的统一名）】', crossAliasHints.join('；'))
    }
    const user = parts.join('\n')

    io.stage = 'assign'
    return await callModel(ctx, route, system, user)
  }

  // ③ 拆筐提示词：主题太大 → 按阶段拆 2~5 组
  async function askSplitTopic(ctx, route, topicName, entries) {
    const system = [
      `你在给一组记忆条目分组。这些条目都在「${topicName}」下，但条数太多（${entries.length} 条）。`,
      '按时间阶段或子话题拆成 2~5 组，每组一个名词短语作组名。',
      '规则：',
      '1 组名必须罩得住组里每一条；优先用用户原话里的词。',
      '2 组名必须是名词短语，过程名不合格。',
      '3 每个序号必须出现且只出现一次，一条都不能漏。',
      '4 只输出 JSON：{"groups":[{"topic":"主题名","ns":[1,2,3]}]}',
    ].join('\n')
    const lines = entries.map((e, i) => `${i + 1}. [${e.time}][${e.type}] ${e.text}`)
    const user = [`【原主题】${topicName}`, '', '【条目】', ...lines].join('\n')
    io.stage = 'split'
    return await callModel(ctx, route, system, user)
  }

  // ②b 并筐提示词：碎主题整组问「哪些讲同一件事」
  // crossAliasHints（0.2.3）：已确认的跨对话别名——同一件事的其他本子里
  // 叫什么名字。并筐顺手归到规范名，跨本主题名从此向规范名收敛（0 模型成本）。
  async function askMergeSmall(ctx, route, entries, crossAliasHints = []) {
    const system = [
      `你在合并记忆账本里"太碎"的主题。下面 ${entries.length} 条记忆各自挂着很小的主题（1~2 条）。`,
      '按"讲的是不是同一件事"分组。',
      '规则：',
      '1 能并的并成一组，给名词短语组名；确实独立的单独成组，沿用原主题名。',
      '2 宁可少并：两件事不一样就不要并。',
      '3 每个序号必须出现且只出现一次。',
      '4 只输出 JSON：{"groups":[{"topic":"主题名","ns":[1,2,3]}]}',
    ].join('\n')
    const lines = entries.map((e, i) => `${i + 1}. [${e.time}][${e.type}][${e.topic}] ${e.text}`)
    const parts = ['【条目】', ...lines]
    if (crossAliasHints.length) {
      parts.push('', '【已确认的跨对话别名：同一件事在其他对话里用的名字】', crossAliasHints.join('；'),
        '组名与上表一致时优先用规范名（箭头右边那个）。')
    }
    const user = parts.join('\n')
    io.stage = 'bucket'
    return await callModel(ctx, route, system, user)
  }

  // ══ §8 文件与状态 ═══════════════════════════════════════════════

  // 事件 → 行（每条带自己的 seq，崩了知道处理到哪）。
  // 只收「人说的」：日志里 user/message 混着大量系统注入
  // （时间戳、AGENTS.md、技能目录……），不进本子，否则就是污染。
  const USER_KINDS = new Set(['user', 'user-approval'])

  // 插件自身发出的汇报卡与 /memo 指令特征（用于 renderItems 过滤，避免把整理汇报及助手对汇报的礼貌回复再记回记忆里）
  const MEMO_CMD_RE = /^\/memo(?:\s|$)/i
  const MEMO_REPORT_RE = /^这一轮(?:整理完了|因模型余额不足|因连续失败)/

  function isMemoReportEvent(e, text) {
    const src = e?.data?.source
    if (src?.kind === 'cordis-host-runner' && String(src.summary || '').startsWith('记忆整理完成')) return true
    if (src?.kind === 'cordis-host-runner' && MEMO_REPORT_RE.test(text)) return true
    return false
  }

  // 修复孤立 UTF-16 代理项（emoji 等 4 字节字符被 .slice() 拦腰截断后会产生半个代理项，
  // 导致 DeepSeek 等严格 JSON/UTF-8 服务端直接报 Failed to parse the request body as JSON）
  function sanitizeUtf16(input) {
    let s = String(input ?? '')
    if (typeof s.toWellFormed === 'function') s = s.toWellFormed()
    else s = s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD')
    return s.replace(/\u0000/g, '')
  }

  function safeSlice(input, max) {
    const s = String(input ?? '')
    if (!Number.isFinite(max) || max <= 0 || s.length <= max) return sanitizeUtf16(s)
    let end = max
    const code = s.charCodeAt(end - 1)
    if (code >= 0xD800 && code <= 0xDBFF) end -= 1   // 不在代理对中间下刀
    return sanitizeUtf16(s.slice(0, end))
  }

  function renderItems(events, config) {
    const items = []
    let skipMemoReply = false
    for (const e of events) {
      if (e.type === 'user/message') {
        const kind = e.data?.source?.kind
        const rawText = messageText(e.data).trim()
        if (isMemoReportEvent(e, rawText)) {
          skipMemoReply = true
          items.push({ seq: e.seq, line: null })
          continue
        }
        if (kind && !USER_KINDS.has(kind)) { items.push({ seq: e.seq, line: null }); continue }
        if (MEMO_CMD_RE.test(rawText)) {
          skipMemoReply = true
          items.push({ seq: e.seq, line: null })
          continue
        }
        skipMemoReply = false
        const text = safeSlice(rawText, config.maxCharsPerEntry).trim()
        const time = fmtTime(e.time)
        items.push({ seq: e.seq, time, text, line: text ? `[${time}] 你：${text}` : null })
        continue
      }
      if (e.type === 'assistant/message') {
        if (skipMemoReply) { items.push({ seq: e.seq, line: null }); continue }
        const text = safeSlice(messageText(e.data?.message), config.maxCharsPerEntry).trim()
        const time = fmtTime(e.time)
        items.push({ seq: e.seq, time, text, line: text ? `[${time}] 我：${text}` : null })
        continue
      }
      items.push({ seq: e.seq, line: null })   // 工具调用等不算「对话」
    }
    return items
  }

  function messageText(message) {
    // user/message 的 data 就是消息本身；assistant/message 的 data.message 才是
    const content = message?.content
    if (!content) return ''
    if (typeof content === 'string') return content
    const parts = []
    for (const b of content) if (b?.type === 'text' && b.text) parts.push(b.text)
    return parts.join('\n')
  }

// 从事件流里识别工具调用。DSH 的真实形状（拿真实日志核过）是：
//   tool/call     { data: { callId, name, arguments } }
//   tool/result   { data: { message: { toolCallId, content: [{type:'text',text}], isError? } } }
// 另外防御式再认几种：assistant/message 里的 tool-call / tool_use 块、
// user/message 里的 tool_result 块、以及 type 里带 tool 的独立事件。
// 认不出的形状跳过——宁可少记，不猜错。
function collectToolEvents(events, config) {
  if ((config.toolLog || 'all') === 'off') return []
  const textOf = (v) => {
    if (v == null) return null
    if (typeof v === 'string') return v
    // 回执正文：content 数组里取所有 text 块
    if (Array.isArray(v)) {
      const t = v.filter((b) => b && typeof b.text === 'string').map((b) => b.text).join('\n')
      if (t) return t
    }
    if (typeof v === 'object' && typeof v.text === 'string') return v.text
    try { return JSON.stringify(v) } catch { return String(v) }
  }
  const rawNative = []   // DSH 原生 tool/call · tool/result
  const rawBlocks = []   // 其它宿主：消息里的块 / 独立工具事件
  for (const e of events) {
    const t = String(e?.type || '')
    const d = e?.data || {}
    // ① DSH 原生：tool/call · tool/result
    if (t === 'tool/call' || t === 'tool/result') {
      const isResult = t === 'tool/result'
      const msg = d.message || {}
      const id = isResult
        ? (msg.toolCallId ?? d.toolCallId ?? d.callId ?? d.toolUseId ?? null)
        : (d.callId ?? d.toolCallId ?? d.toolUseId ?? null)
      if (isResult) {
        rawNative.push({
          seq: e.seq, time: e.time, kind: 'result', name: String(d.name || msg.name || ''),
          args: null,
          result: textOf(msg.content ?? d.content ?? d.result ?? d.output),
          ok: (msg.isError === true || d.isError === true || d.ok === false) ? false : true,
          ms: d.ms ?? d.durationMs ?? null, id,
        })
      } else {
        rawNative.push({
          seq: e.seq, time: e.time, kind: 'call', name: String(d.name ?? d.toolName ?? d.tool ?? '工具'),
          args: textOf(d.arguments ?? d.input ?? d.args),
          result: null, ok: null, ms: null, id,
        })
      }
      continue
    }
    // ② 其它宿主：独立工具事件
    if (/tool/i.test(t) && t !== 'tool/call' && t !== 'tool/result') {
      const name = d.toolName ?? d.tool ?? d.name ?? d.call?.name ?? d.tool_call?.name ?? d.part?.name
      if (!name && !d.result && !d.output) continue
      rawBlocks.push({
        seq: e.seq, time: e.time, kind: /result|output|回执/i.test(t) ? 'result' : 'call',
        name: String(name || '工具'),
        args: textOf(d.input ?? d.args ?? d.arguments ?? d.call?.input ?? d.tool_call?.input),
        result: textOf(d.result ?? d.output ?? d.content ?? null),
        ok: d.ok === false || d.isError === true ? false : null,
        ms: d.ms ?? d.durationMs ?? null,
        id: d.toolUseId ?? d.tool_use_id ?? d.call?.id ?? d.callId ?? null,
      })
      continue
    }
    // ③ 消息里的块
    const blocks = Array.isArray(d?.message?.content) ? d.message.content : (Array.isArray(d?.content) ? d.content : null)
    if (blocks) {
      for (const b of blocks) {
        if (!b || typeof b !== 'object') continue
        if (b.type === 'tool-call' || b.type === 'tool_use' || b.type === 'tool_call') {
          rawBlocks.push({ seq: e.seq, time: e.time, kind: 'call', name: String(b.name || b.toolName || '工具'),
            args: textOf(b.input ?? b.arguments), result: null, ok: null, ms: null, id: b.id ?? b.toolCallId ?? null })
        } else if (b.type === 'tool_result' || b.type === 'tool-result') {
          rawBlocks.push({ seq: e.seq, time: e.time, kind: 'result', name: String(b.toolName || b.name || ''),
            args: null, result: textOf(b.content ?? b.text), ok: b.isError === true ? false : true,
            ms: null, id: b.toolUseId ?? b.tool_call_id ?? b.toolCallId ?? null })
        }
      }
    }
  }
  // DSH 会把同一次调用同时发成「tool/call 事件」和「assistant 消息里的 tool-call 块」，
  // 两边都收就会记成双份。有原生事件就以原生为准，块形状只作兜底。
  const use = rawNative.length ? rawNative : rawBlocks
  const seen = new Set()
  const out = []
  for (const c of use) {
    const key = c.kind + '|' + (c.id || c.name + '|' + c.time)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(c)
  }
  return out
}

  // 配对：调用 ↔ 回执。有 id 按 id；没 id 按名字 FIFO（同名连发时可能配错对，
  // 概率低、后果轻——只是成败标错行，流水行数不变）。配不上的各自成行。
  function pairToolCalls(raw) {
    const calls = []
    const byId = new Map()
    const byName = new Map()
    for (const ev of raw) {
      if (ev.kind === 'result') {
        let target = null
        if (ev.id && byId.has(ev.id)) target = byId.get(ev.id)
        else { const q = byName.get(ev.name); if (q && q.length) target = q.shift() }
        if (target) {
          if (ev.result != null) target.result = ev.result
          target.ok = target.ok ?? ev.ok
          target.ms = target.ms ?? ev.ms
          continue
        }
        calls.push({ ...ev })   // 孤儿回执：自己成一行（前面对不上主调用）
        continue
      }
      const call = { ...ev }
      calls.push(call)
      if (ev.id) byId.set(ev.id, call)
      if (ev.name) { if (!byName.has(ev.name)) byName.set(ev.name, []); byName.get(ev.name).push(call) }
    }
    return calls
  }

  // 一条流水行：[时间][工具名] 参数 → 成败·耗时：结果摘要（逐段截断）
  function toolLine(c, config) {
    const cap = (s) => {
      const v = String(s ?? '').replace(/\s+/g, ' ').trim()
      const n = config.toolMaxChars ?? 200
      return v.length > n ? v.slice(0, n) + `…(共 ${v.length} 字)` : v
    }
    const args = cap(c.args)
    const res = cap(c.result)
    const tail = []
    tail.push(c.ok === false ? '失败' : 'ok')
    if (c.ms != null) tail.push(`${Math.round(Number(c.ms))}ms`)
    return `[${fmtTime(c.time)}][${c.name}]` + (args ? ` ${args}` : '')
      + ` → ${tail.join(' · ')}` + (res ? `：${res}` : '')
  }

  // 写流水：合并连击 → 更新聚合 → 重写头部汇总 + 追加流水 → 超限滚动归档。
  // 每次整理最多跑一次（runNotebook ⓪ 调）；纯本地，0 模型。
  async function flushToolLedger(dir, folder, title, rawCalls, state, sid, config) {
    const file = path.join(dir, folder, '工具.md')
    const archive = path.join(dir, folder, '工具-归档.md')

    // ① 配对 + 去连击（同工具+同参数的相邻调用 → 一行 ×N，取最后一次的成败/结果）
    const paired = pairToolCalls(rawCalls).sort((a, b) => a.seq - b.seq)
    const merged = []
    for (const c of paired) {
      const prev = merged[merged.length - 1]
      if (prev && prev.name === c.name && prev.args === c.args && (prev.ok === false) === (c.ok === false)) {
        prev.count = (prev.count || 1) + 1
        prev.time = c.time            // 显示最后一次的时间
        prev.ok = c.ok ?? prev.ok
        if (c.result != null) prev.result = c.result
        prev.ms = c.ms ?? prev.ms
        continue
      }
      merged.push({ ...c, count: 1 })
    }

    // ② 聚合进 state（只存计数，不存正文——运行内存的闸门）
    const nb = state.notebooks[sid] = { ...(state.notebooks[sid] || {}) }
    const stats = nb.toolStats = { ...(nb.toolStats || {}) }
    for (const c of merged) {
      const s = stats[c.name] = { ...(stats[c.name] || { calls: 0, fails: 0, last: '' }) }
      s.calls += c.count
      if (c.ok === false) s.fails += c.count
      s.last = fmtTime(c.time)
    }

    // ③ 拼文件：头部 + 汇总（重算）+ 旧流水 + 新行。旧文件被用户改坏就当空的，
    //    汇总反正在 state 里，下次重写就回来了。
    const old = (await fs.readFile(file, 'utf8').catch(() => '')) || ''
    const at = old.indexOf('## 流水')
    const oldBody = at >= 0 ? old.slice(at + '## 流水'.length).replace(/^\n+/, '').replace(/\n+$/, '') : ''
    const newLines = merged.map((c) => toolLine(c, config) + (c.count > 1 ? `（×${c.count}）` : ''))
    let body = (oldBody ? oldBody + '\n' : '') + newLines.join('\n') + '\n'

    // ④ 滚动归档：行数超限 → 最旧一半进 工具-归档.md（历史不丢，主文件保持可读）
    let rolled = 0
    const max = config.toolLedgerMaxLines ?? 2000
    let bodyLines = body.split('\n').filter((l) => l.trim())
    if (max > 0 && bodyLines.length > max) {
      const cut = Math.floor(bodyLines.length / 2)
      let arch = (await fs.readFile(archive, 'utf8').catch(() => '')) || ''
      if (!arch.trim()) arch = '# 工具-归档\n\n> 主文件滚动归档的旧流水；完整历史保留在这份里。\n\n## 流水\n'
      arch = arch.replace(/\n*$/, '\n') + bodyLines.slice(0, cut).join('\n') + '\n'
      await fs.mkdir(path.dirname(archive), { recursive: true })
      await writeAtomic(archive, arch)
      bodyLines = bodyLines.slice(cut)
      body = bodyLines.join('\n') + '\n'
      rolled = cut
    }

    const head = [
      `# ${title || folder} · 工具调用流水`, '',
      '> 旁录：完整记录每一次工具调用（append-only）。独立于 记忆.md 本体，',
      '> 不进合并/检索载荷（0 token）；删了不可重建——会话日志清了就没了。',
      '> 汇总表由程序维护；流水按时间追加。旋钮：面板「工具调用流水」卡或 cordis.patch。', '',
      '## 汇总（程序维护，勿手改）', '',
      '| 工具 | 调用 | 失败 | 最近使用 |', '|---|---|---|---|',
      ...Object.entries(stats).sort((a, b) => b[1].calls - a[1].calls)
        .map(([n, s]) => `| ${n} | ${s.calls} | ${s.fails} | ${s.last} |`),
      '', '## 流水', '',
    ]
    await fs.mkdir(path.dirname(file), { recursive: true })
    await writeAtomic(file, head.join('\n') + '\n' + body)
    return { recorded: merged.reduce((a, c) => a + c.count, 0), lines: newLines.length, rolled }
  }

  function chunkItems(items, maxChars) {
    // 按字数切段；null 行只推进 seq（工具/系统事件也要算进进度，尾部残余 seq 挂到最后一段，避免反复空跑）
    // dseqs / dlines 只记正文对话事件，供记录阶段按内容+时间精准锚定 [出:seq]
    const chunks = []
    let cur = { lines: [], seqs: [], dseqs: [], dlines: [], size: 0 }
    for (const it of items) {
      if (it.line === null) { cur.seqs.push(it.seq); continue }
      if (cur.size + it.line.length > maxChars && cur.lines.length) {
        chunks.push(cur); cur = { lines: [], seqs: [], dseqs: [], dlines: [], size: 0 }
      }
      cur.lines.push(it.line)
      cur.seqs.push(it.seq)
      cur.dseqs.push(it.seq)
      cur.dlines.push({ seq: it.seq, time: it.time || '', text: it.text || it.line })
      cur.size += it.line.length + 1
    }
    if (cur.lines.length) chunks.push(cur)
    else if (cur.seqs.length && chunks.length) chunks[chunks.length - 1].seqs.push(...cur.seqs)
    return chunks.map((c) => ({ text: c.lines.join('\n'), seqs: c.seqs, dseqs: c.dseqs, dlines: c.dlines }))
  }

  // 模型回的话里找第一个 { … } 再 JSON.parse（容忍前后多话）
  function parseJsonObject(raw) {
    let text = String(raw || '').trim()
    text = text.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim()
    const start = text.indexOf('{')
    const end = text.lastIndexOf('}')
    if (start < 0 || end < 0) return { ok: false, obj: null }
    try {
      const obj = JSON.parse(text.slice(start, end + 1))
      if (!obj || typeof obj !== 'object') return { ok: false, obj: null }
      return { ok: true, obj }
    } catch {
      return { ok: false, obj: null }
    }
  }

  function normalizeProfile(raw) {
    if (!raw || typeof raw !== 'object') return null
    const out = {
      what: String(raw.what || '').trim(),
      where: String(raw.where || '').trim(),
      keywords: Array.isArray(raw.keywords) ? raw.keywords.map((k) => String(k).trim()).filter(Boolean).slice(0, 8) : [],
    }
    if (!out.what && !out.where && !out.keywords.length) return null
    return out
  }

  function mergeProfile(prev, next) {
    if (!next) return prev || null
    const out = {
      what: next.what || prev?.what || '',
      where: next.where || prev?.where || '',
      keywords: next.keywords?.length ? next.keywords : (prev?.keywords || []),
    }
    if (!out.what && !out.where && !out.keywords.length) return prev || null
    return out
  }

  // 条目行：[时间][类型][主题?][状态?][出:seq?] 正文；主题可以缺（待归）
  // 第 4 个方括号是状态（[失效:时间]），第 5 个可选方括号是出处锚点（[出:seq]）。
  // 用负向前瞻 (?!出:) 避免主题或状态为空时贪婪吃掉 [出:seq]。
  const ENTRY_RE = /^\[([^\]]+)\]\[([^\]]*)\](?:\[(?!出:)([^\]]*)\])?(?:\[(?!出:)([^\]]*)\])?(?:\[出:(\d+)\])?\s*(.+)$/

  function parseNotebook(md) {
    // 把本子解析回结构（合并阶段要读旧条目）
    const profile = { what: '', where: '', keywords: [] }
    const entries = []
    let section = ''
    for (const raw of String(md || '').split('\n')) {
      const line = raw.trimEnd()
      if (line.startsWith('> ')) {
        if (line.startsWith('> 在哪：')) profile.where = line.slice(5).trim()
        else if (line.startsWith('> 关键词：')) profile.keywords = line.slice(6).split('·').map((s) => s.trim()).filter(Boolean)
        else if (!profile.what) profile.what = line.slice(2).trim()
        continue
      }
      if (line.startsWith('## ')) { section = line.slice(3).trim(); continue }
      if (section !== '记忆') continue
      const m = line.match(ENTRY_RE)
      if (!m) continue
      const text = m[6].trim()
      if (!text) continue
      entries.push({
        time: m[1].trim(),
        type: m[2].trim(),
        topic: (m[3] || '').trim(),
        status: (m[4] || '').trim(),
        ...(m[5] ? { fromSeq: Number(m[5]) } : {}),
        text,
      })
    }
    return { profile, entries }
  }

  function renderEntryLine(e) {
    const tags = `[${e.type}]`
      + (e.topic ? `[${e.topic}]` : '')
      + (e.status ? `[${e.status}]` : '')
      + (Number.isInteger(e.fromSeq) ? `[出:${e.fromSeq}]` : '')
    return `[${e.time}]${tags} ${e.text}`
  }

  // 文件不存在时先立骨架（名片 + 两个节），之后记录阶段只往后追加
  async function ensureSkeleton(filePath, title, profile) {
    const exists = await fs.stat(filePath).then(() => true).catch(() => false)
    if (exists) {
      const head = await fs.readFile(filePath, 'utf8').catch(() => '')
      if (head.trim()) return
    }
    const out = ['# ' + title]
    if (profile && (profile.what || profile.where)) {
      out.push('')
      if (profile.what) out.push('> ' + profile.what)
      if (profile.where) out.push('> 在哪：' + profile.where)
      if (profile.keywords?.length) out.push('> 关键词：' + profile.keywords.join(' · '))
    }
    out.push('', '## 主题', '- （还没有主题）', '', '## 记忆', '')
    await fs.mkdir(path.dirname(filePath), { recursive: true })
    await writeAtomic(filePath, out.join('\n'))
  }

  // 原子写：先写 .tmp 再改名，磁盘上永远看得到完整版
  async function writeAtomic(filePath, content) {
    const tmp = `${filePath}.tmp`
    await fs.writeFile(tmp, content, 'utf8')
    await fs.rename(tmp, filePath)
  }

  // 派生视图：每个主题一节，条目按时间连续排列。只读、可随时重建。
  function renderTopicView(title, entries) {
    const byTopic = new Map()
    for (const e of entries) {
      if (!e.topic) continue
      if (!byTopic.has(e.topic)) byTopic.set(e.topic, [])
      byTopic.get(e.topic).push(e)
    }
    const plain = entries.filter((e) => !e.topic)
    const out = ['# ' + title + ' · 主题视图', '',
      '> 派生视图：同一个主题的条目聚在这里，方便按主题读完。',
      '> 在这里改动无效——下次整理会按 记忆.md 重建。本体仍是 记忆.md。', '',
      '共 ' + byTopic.size + ' 个主题、' + (entries.length - plain.length) + ' 条带主题的条目。', '']
    const sorted = [...byTopic.entries()].sort((a, b) => b[1].length - a[1].length)
    for (const [topic, list] of sorted) {
      list.sort((a, b) => String(a.time).localeCompare(String(b.time)))
      out.push('## ' + topic + '（' + list.length + ' 条 · ' + list[0].time + ' ~ ' + list[list.length - 1].time + '）', '')
      for (const e of list) out.push('- \`' + e.time + '\` [' + e.type + ']' + (e.status ? ' [' + e.status + ']' : '') + ' ' + e.text)
      out.push('')
    }
    if (plain.length) {
      out.push('## 还没有主题（' + plain.length + ' 条）', '')
      for (const e of plain) out.push('- \`' + e.time + '\` [' + e.type + ']' + (e.status ? ' [' + e.status + ']' : '') + ' ' + e.text)
      out.push('')
    }
    return out.join('\n')
  }

  // 整本渲染（合并阶段的最终形态）：名片 + 主题表 + 时间流条目
  function renderNotebook(title, profile, entries) {
    const topics = new Map()
    for (const e of entries) {
      if (!e.topic) continue
      const t = topics.get(e.topic) || { count: 0, from: '', to: '' }
      t.count++
      if (!t.from || e.time < t.from) t.from = e.time
      if (!t.to || e.time > t.to) t.to = e.time
      topics.set(e.topic, t)
    }
    const out = ['# ' + title]
    if (profile && (profile.what || profile.where)) {
      out.push('')
      if (profile.what) out.push('> ' + profile.what)
      if (profile.where) out.push('> 在哪：' + profile.where)
      if (profile.keywords?.length) out.push('> 关键词：' + profile.keywords.join(' · '))
    }
    out.push('', '## 主题')
    if (!topics.size) out.push('- （还没有主题）')
    for (const [name, t] of topics) {
      const from = t.from.slice(0, 10)
      const to = t.to.slice(0, 10)
      out.push(`- ${name} · ${t.count} 条 · ${from === to ? from : `${from}~${to}`}`)
    }
    out.push('', '## 记忆')
    for (const e of entries) out.push(renderEntryLine(e))
    return out.join('\n') + '\n'
  }

  // 把模型的 assign/drop/rewrite 应用到「它看到的那批」上。
  // 序号只在这批里有效，越界的一律忽略（模型偶尔会多嘴）。
  function applyPlan(entries, payload, plan) {
    let changed = false
    const idx = (n) => (Number.isInteger(n) && n >= 1 && n <= payload.length ? n - 1 : -1)
    for (const a of Array.isArray(plan?.assign) ? plan.assign : []) {
      const i = idx(a?.n)
      if (i < 0) continue
      const topic = String(a?.topic || '').trim()
      if (!topic || payload[i].topic === topic) continue
      payload[i].topic = topic
      changed = true
    }
    for (const r of Array.isArray(plan?.rewrite) ? plan.rewrite : []) {
      const i = idx(r?.n)
      if (i < 0) continue
      const text = String(r?.text || '').trim()
      if (!text) continue
      payload[i].text = text
      if (r?.time) payload[i].time = String(r.time).trim()
      changed = true
    }
    // 改口：旧条目保留，只写一个结构化的状态字段 [失效:<新条目的时间>]。
    // 为什么不写进正文：正文要参与检索的片段匹配，加前缀会把「已被取代」这类词
    // 混进内容分（旧条目反而更容易被命中）。放进括号里，程序能读、正文保持干净。
    for (const sp of Array.isArray(plan?.supersede) ? plan.supersede : []) {
      const iOld = idx(sp?.n)
      const iNew = idx(sp?.by)
      if (iOld < 0) continue
      const e = payload[iOld]
      if (!e || e.status) continue
      if (!e.topic) continue   // 无主题的新条目不能被标失效：写出来会少一个方括号，重解析会把状态读成主题
      const when = iNew >= 0 && payload[iNew]?.time ? payload[iNew].time : ''
      e.status = '失效' + (when ? ':' + when : '')
      changed = true
    }
    const dropped = new Set(
      (Array.isArray(plan?.drop) ? plan.drop : [])
        .map((n) => idx(n))
        .filter((i) => i >= 0)
        .map((i) => payload[i]),
    )
    const out = dropped.size ? entries.filter((e) => !dropped.has(e)) : entries
    if (dropped.size) changed = true
    return { entries: out, changed }
  }

  // 拆筐/并筐共用：把条目按模型给的组号重新打主题
  function applySplit(subs, plan) {
    let changed = false
    for (const g of Array.isArray(plan?.groups) ? plan.groups : []) {
      const topic = String(g?.topic || '').trim()
      if (!topic) continue
      for (const n of Array.isArray(g?.ns) ? g.ns : []) {
        const e = subs[Number(n) - 1]
        if (e && e.topic !== topic) { e.topic = topic; changed = true }
      }
    }
    return changed
  }

  // ── 状态文件（磁盘唯一真值） ───────────────────────────────────

  function freshState() {
    // state 的形状：notebooks + 自动跑心跳 + 错误 + 诊断。
    // 检索参数不在 state 里，唯一来源是插件配置 config.relational。
    return {
      version: 2,
      notebooks: {},
      lastAutoRun: null,
      lastError: null,
    }
  }

  async function loadState(dir) {
    const file = path.join(dir, '.state.json')
    let raw
    try { raw = await fs.readFile(file, 'utf8') } catch { return freshState() }
    raw = raw.replace(/^\uFEFF/, '')   // PowerShell 写出来的 BOM 会让 JSON.parse 直接挂
    try {
      const parsed = JSON.parse(raw)
      if (!parsed.notebooks) parsed.notebooks = {}
      return parsed
    } catch (error) {
      // 解析不了绝不能拿空状态覆盖：把坏文件改名留档
      const bad = `${file}.bad-${Date.now()}`
      try { await fs.rename(file, bad) } catch { /* ignore */ }
      const s = freshState()
      s.lastError = `状态文件读不了（${error.message}），已留档为 ${path.basename(bad)}`
      return s
    }
  }

  async function saveState(dir, state) {
    lastRunDir = dir
    if (state?.lastDiag) runtime.lastDiag = state.lastDiag
    // 防事故：磁盘上还有本子，而这次要写的状态一本都没有 → 拒绝覆盖。
    // （2026-10-31 09:09 就是这样被写空的：一个停用后的定时器带着空状态落盘）
    try {
      const onDisk = JSON.parse((await fs.readFile(path.join(dir, '.state.json'), 'utf8')).replace(/^\uFEFF/, ''))
      const diskCount = Object.keys(onDisk?.notebooks || {}).length
      const mineCount = Object.keys(state?.notebooks || {}).length
      // 防事故（记忆.md 10-31 09:09 索引丢失事件）：空状态不许覆盖有索引的状态。
      // 停用残留定时器带空状态落盘，正是它把 notebooks 索引 2 本写成 0 本。
      // 反向（非空盖空）不拦：那是合法的索引重建路径（09:09 事故的恢复方式），
      // 拦掉会让磁盘一旦被写空就无法自愈。
      if (diskCount > 0 && mineCount === 0) {
        runtime.lastError = `拒绝写入空状态：磁盘上还有 ${diskCount} 本记忆`
        return
      }
    } catch { /* 没有旧文件、或旧文件是坏的，照常写 */ }
    await fs.mkdir(dir, { recursive: true })
    if ('relational' in state) delete state.relational   // 参数归插件配置，state 不留旧份
    const target = path.join(dir, '.state.json')
    const tmp = target + '.tmp'
    await fs.writeFile(tmp, JSON.stringify(state, null, 2), 'utf8')
    await fs.rename(tmp, target)   // 原子替换：读到的永远是完整文件
  }


  // 目录.md：一场三行（名字+规模+开关 / 主要 5 主题 / 关键词）
  // + 一块「关系检索」状态区（本次新增，让 md 视图和面板同源）
  // ⚠️ 0.2.0 打包时漏掉的两个小工具（0.1.0 里有，这里补回来）
  // 文件夹名 = 对话名（Windows 非法字符换成全角），撞名加 -2
  function sanitize(name) {
    return String(name || '')
      .replace(/[\\/:*?"<>|]/g, (c) => ({ '\\': '＼', '/': '／', ':': '：', '*': '＊', '?': '？', '"': '＂', '<': '＜', '>': '＞', '|': '｜' }[c]))
      .replace(/[\u0000-\u001f]/g, '')
      .replace(/[.\s]+$/g, '')
      .slice(0, 60)
      .trim()
  }

  function buildFolderName(title, sid, state) {
    const base = sanitize(title) || `session-${String(sid).replace(/^session-/, '').slice(0, 8)}`
    const taken = new Set(
      Object.entries(state.notebooks)
        .filter(([k]) => k !== sid)
        .map(([, v]) => v.folder)
        .filter(Boolean),
    )
    if (!taken.has(base)) return base
    let i = 2
    while (taken.has(`${base}-${i}`)) i++
    return `${base}-${i}`
  }

  async function updateIndex(dir, state) {
    const rows = []
    for (const [, entry] of Object.entries(state.notebooks)) {
      if (!entry?.folder || entry.hidden === true) continue
      const md = await fs.readFile(path.join(dir, entry.folder, '记忆.md'), 'utf8').catch(() => '')
      const parsed = parseNotebook(md)
      const counts = new Map()
      for (const e of parsed.entries) if (e.topic) counts.set(e.topic, (counts.get(e.topic) || 0) + 1)
      const topics = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t)
      rows.push({
        title: entry.folder,
        topics,
        count: parsed.entries.length,
        auto: entry.auto === true,
        keywords: entry.profile?.keywords || [],
      })
    }
    rows.sort((a, b) => a.title.localeCompare(b.title, 'zh'))
    const lines = [
      '# 目录', '',
      '一行一场对话；主题全表在本子开头的 `## 主题` 里，这里只列最主要的几个。',
      '答旧事（同主题的历史条目）：读对应那本文件夹里的 `主题视图.md`（同主题条目已聚成一块），不要通读 `记忆.md`。', '',
      '查工具调用历史：读对应那本文件夹里的 `工具.md`（头部按工具汇总，下面逐次流水；append-only 旁录）。',
    ]
    for (const r of rows) {
      const flags = [r.auto ? '自动开' : '不自动'].join(' · ')
      lines.push(`- **${r.title}** · ${r.count} 条 · ${r.topics.length} 个主题 · ${flags}`)
      if (r.topics.length) {
        const top = r.topics.slice(0, 5).join(' / ')
        const more = r.topics.length > 5 ? `（共 ${r.topics.length} 个）` : ''
        lines.push(`  主要：${top}${more}`)
      }
      if (r.keywords.length) lines.push(`  关键词：${r.keywords.join(' / ')}`)
    }

    // ⭐ 关系检索状态区：参数 + 上次检索留痕。
    // 这块和面板读的是同一份数据（state.relational / state.lastDiag.relational），
    // 所以「md 视图」和「设置面板」永远一致 —— 这就是对齐的可见证据。
    const rel = relParamsOf(config)
    const diag = state.lastDiag?.relational
    lines.push('', '## 关系检索', '')
    lines.push(`当前算法：**${REL_ALGO_LABEL[rel.algorithm] || rel.algorithm}**`)
    lines.push(`参数：内容权重 ${rel.alpha} · 新鲜度半衰期 ${rel.halfLifeDays} 天 · 主题数上限 ${rel.relatedTopics} · 旧条带上限 ${rel.relatedOldMax} · 最低得分 ${rel.minWeight}`)
        lines.push(`改参数：DSH 设置 → 记忆（改完立即生效）。`)
    if (diag?.topScores?.length) {
      lines.push(`上次检索（${state.lastDiag?.at?.slice(5, 16) || ''}）：带进合并的主题 ${diag.topics?.join(' / ') || '（无）'}；得分最高的旧条目：`)
      for (const t of diag.topScores) lines.push(`  - ${t.topic ? `[${t.topic}] ` : ''}${t.text}（${t.score}）`)
    }
    await fs.mkdir(dir, { recursive: true })
    const indexPath = path.join(dir, '目录.md')
    // 保留尾部已有的「## 跨对话归纳」区，防止 updateIndex 把 appendDistillSection 写的内容冲掉
    const prevMd = await fs.readFile(indexPath, 'utf8').catch(() => '')
    const prevLines = prevMd ? prevMd.split('\n') : []
    const distillAt = prevLines.findIndex((l) => l.trim() === '## 跨对话归纳')
    const distillTail = distillAt >= 0 ? '\n' + prevLines.slice(distillAt).join('\n').trimEnd() + '\n' : ''
    await writeAtomic(indexPath, lines.join('\n') + '\n' + distillTail)
    if (!runtime.knownDirs.includes(dir)) runtime.knownDirs.push(dir)
    refreshPromptIndexSync()
    await renderSwitches(dir, state)
  }

  const REL_ALGO_LABEL = { hybrid: '混合检索（内容 + 时间）', classic: '滑窗关键词（旧版）', recency: '纯时间衰减' }

  // 开关.md：每场一行的视图（给人看的；程序只认 state）
  async function renderSwitches(dir, state) {
    const rows = []
    for (const [, entry] of Object.entries(state.notebooks)) {
      if (!entry?.folder || entry.hidden === true) continue
      rows.push({
        name: entry.folder,
        auto: entry.auto === true ? '开' : '关',
        at: entry.updatedAt ? new Date(entry.updatedAt).toLocaleString('zh-CN', { hour12: false }).replace(/:\d\d$/, '') : '',
      })
    }
    rows.sort((a, b) => a.name.localeCompare(b.name, 'zh'))
    const rel = relParamsOf(config)
    const lines = [
      '# 开关', '',
      '这一屏是从插件状态渲染出来的，程序只认 `.state.json`；这里改字没用。', '',
      '| 对话 | 自动 | 最后更新 |',
      '|---|---|---|',
      ...rows.map((r) => `| ${r.name} | ${r.auto} | ${r.at} |`), '',
      `**关系检索**：当前 ${REL_ALGO_LABEL[rel.algorithm] || rel.algorithm}（内容权重 ${rel.alpha} / 半衰期 ${rel.halfLifeDays} 天）`,
        `改参数：DSH 设置 → 记忆（改完立即生效）`,
    ]
    await fs.mkdir(dir, { recursive: true })
    await writeAtomic(path.join(dir, '开关.md'), lines.join('\n') + '\n')
  }

  // ── 小工具 ───────────────────────────────────────────────────────

  async function titleOf(ctx, sid) {
    try {
      const sq = getSessionQuery(ctx)
      const snap = sq ? await sq.readTitle(sid) : null
      return snap?.title || ''
    } catch { return '' }
  }

  async function lastSeqOf(ctx, sid) {
    try {
      readCount++
      const sq = getSessionQuery(ctx)
      const snap = sq ? await sq.readSession(sid) : null
      const events = snap?.events || []
      return events.length ? events[events.length - 1].seq : -1
    } catch { return -1 }
  }

  function normPath(p) {
    return path.resolve(String(p)).replace(/\\/g, '/').toLowerCase()
  }

  function fmtTime(ms) {
    const d = new Date(ms || Date.now())
    const p = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
  }

  // 检索得分 top N（写诊断用；面板「检索透明度」区读它）
  // entryKey 格式为 3 段 `${time}|${type}|${text}`（不含 topic），topic 从 picked 查找补回。
  function topScores(scores, n, picked = []) {
    if (!scores || !Object.keys(scores).length) return []
    const topicByKey = new Map()
    for (const e of picked || []) {
      if (e && e.topic) topicByKey.set(`${e.time}|${e.type}|${e.text}`, e.topic)
    }
    return Object.entries(scores)
      .filter(([, v]) => typeof v === 'number' && Number.isFinite(v))
      .sort((a, b) => b[1] - a[1])
      .slice(0, n)
      .map(([k, v]) => {
        const [time, type, ...rest] = k.split('|')
        const text = rest.join('|')
        return { topic: topicByKey.get(k) || '', text: text.slice(0, 40), time, type, score: v }
      })
  }

  // 合并里「挑出来的旧条目」去重（同一条可能既命中主题又是碎主题）
  function dedupePick(list) {
    const seen = new Set()
    const out = []
    for (const e of list || []) {
      const k = `${e.time}|${e.type}|${e.text}`
      if (seen.has(k)) continue
      seen.add(k); out.push(e)
    }
    return out
  }

  // ══ §10 跨对话归纳层（0.2.3 新增，队友重点读这段） ═════════════
  //
  // 要解决的问题：同一个话题散落在不同对话的本子里（各本起了相近
  // 但不同的主题名），单本内的 合并/并筐/拆筐 管不到跨本的情况。
  //
  // 三条设计原则：
  //   1 归纳层是纯派生视图：memory\归纳\ 每次从各本子重新生成，可全量
  //     重建；各本子的 记忆.md 正文一个字节都不改——「条目是本体」
  //     是 0.1.0 定的，不翻案。
  //   2 识别同一件事：主题名完全相同的跨本出现 → 直接归堆（零成本）。
  //     名字不同的 → 用 retrieval.js 的 nameSim（n-gram 重合）本地筛
  //     候选对（零成本），只把 top N 对送一次模型确认「是不是同一
  //     件事 + 统一叫什么名」。确认结果持久化在 归纳\.index.json。
  //   3 每个跨本主题出一份 归纳\<主题>.md：各本条目按时间线合并
  //     （带来源标注）+ 一段模型归纳。归纳段按内容 hash 缓存，内容
  //     没变就不重新花钱；每轮最多更新 distillMaxSummary 个。
  //
  // 触发：/memo 归纳（手动：全量候选确认，上限 10 对/轮）；
  // 每日自动跑完跟一次（只确认 distillMaxConfirm 对）；
  // 开机 4 秒刷视图时跟一次（纯本地归堆，0 模型调用）。

  const hashOf = (text) =>
    createHash('sha1').update(String(text)).digest('hex').slice(0, 16)

  async function runDistill(ctx, config, opts = {}) {
    // 先找到第一份有 state 的 memory/，归纳层就落在它下面
    const dirs = await collectDirsWithState()
    if (!dirs.length) return { ok: false, msg: '还没有 memory/ 目录，先打一次 /memo 再归纳' }
    const distillDir = path.join(dirs[0], '归纳')

    // ── 收集：所有工作区、所有本子的「主题 → 条目」 ─────────────
    // 跨工作区可能存在同名对话文件夹（如都有 Greeting），用 dir::folder 作 key 防互相覆盖
    const folderTopics = new Map()   // uniqueKey → { label, topics: Map<topic, entries[]> }
    const folderNameCount = new Map()
    const rawBooks = []
    for (const dir of dirs) {
      const state = await loadState(dir)
      for (const [, entry] of Object.entries(state.notebooks)) {
        if (!entry?.folder || entry.hidden === true) continue
        rawBooks.push({ dir, folder: entry.folder })
        folderNameCount.set(entry.folder, (folderNameCount.get(entry.folder) || 0) + 1)
      }
    }
    for (const { dir, folder } of rawBooks) {
      const wsName = path.basename(path.dirname(dir))
      const label = (folderNameCount.get(folder) || 0) > 1 ? `${folder}（${wsName}）` : folder
      const md = await fs.readFile(path.join(dir, folder, '记忆.md'), 'utf8').catch(() => '')
      const topics = new Map()
      for (const e of parseNotebook(md).entries) {
        if (!e.topic) continue
        if (!topics.has(e.topic)) topics.set(e.topic, [])
        topics.get(e.topic).push({ ...e, folder: label })
      }
      folderTopics.set(`${dir}::${folder}`, { label, topics })
    }

    // ── 归纳映射：规范名 ← 别名（已确认的跨本同名/异名归堆） ────
    let mapFile = null
    try {
      mapFile = JSON.parse((await fs.readFile(path.join(distillDir, '.index.json'), 'utf8')).replace(/^\uFEFF/, ''))
    } catch { mapFile = null }
    const confirmed = mapFile?.confirmed || {}
    // 别名 → 规范名；映射可能形成链（A→B、B→C），折到尽头为止（防死循环）
    const canonOf = (name) => {
      let cur = name
      for (let g = 0; g < 10 && confirmed[cur]; g++) cur = confirmed[cur]
      return cur
    }
    const canonMapOf = () => {
      const m = new Map()
      for (const [, { label, topics }] of folderTopics) {
        for (const [name, list] of topics) {
          const c = canonOf(name)
          if (!m.has(c)) m.set(c, { canon: c, aliases: new Set(), sources: new Set(), entries: [] })
          const t = m.get(c)
          t.aliases.add(name)
          t.sources.add(label)
          t.entries.push(...list)
        }
      }
      return m
    }

    // ── 候选对：规范名两两比较。0.2.3 修订：候选池不再按「条数≥2」筛
    // （那会把「每本 1 条 × N 本」的散主题挡在归纳层外面），改为
    // 按「跨几本 + 总条数」加权取前 N，封顶防 O(n²) 爆炸（大库 400+
    // 主题时 n² 上百万对，nameSim 纯本地虽不花钱但不能跑几分钟）。
    let m = canonMapOf()
    const weightOf = (n) => {
      const c = m.get(n)
      return c.sources.size * 3 + c.entries.length   // 跨本优先，总条数补位
    }
    const candCap = Math.max(1, config.distillCandidateTop || 80)
    const topNames = [...m.keys()]
      .sort((a, b) => weightOf(b) - weightOf(a))
      .slice(0, candCap)
    const queue = []
    for (let i = 0; i < topNames.length; i++) {
      for (let j = i + 1; j < topNames.length; j++) {
        const a = topNames[i], b = topNames[j]
        if (confirmed[a] || confirmed[b]) continue      // 已确认过的不重问
        const score = nameSim(a, b)
        if (score >= (config.distillMinScore || 0.15)) queue.push({ a, b, score })
      }
    }
    queue.sort((x, y) => y.score - x.score)

    // ── 确认：一次模型调用问 top N 对（N：手动 10 / 自动 distillMaxConfirm） ──
    const cap = opts.manual ? 10 : (config.distillMaxConfirm ?? 3)
    let confirmedPairs = 0
    let jevBefore = io.jev || 0   // 记下起点：汇报「其中 N 对由 JEV 本地判官判定」
    if (toConfirmLength(queue, confirmed) && cap > 0) {
      try {
        const answers = await askConfirmTopics(ctx, config, queue.slice(0, cap), m)
        for (const ans of answers) {
          // 折进映射：两个名字都指向确认方给的统一名
          confirmed[ans.pair.a] = ans.canonical
          confirmed[ans.pair.b] = ans.canonical
          confirmedPairs++
        }
      } catch (error) {
        // 确认失败不阻塞归堆：候选留在 queue 里，下一轮再问
        runtime.lastError = `归纳确认没做完：${String(error?.message || error)}`
      }
    }

    // 把确认结果重新折一遍，得到最终归堆
    m = canonMapOf()
    // 跨 ≥2 本就进归纳（散主题放开后的门槛：工具调用 = 每本 1~4 条 × N 本）。
    // 标记「散线」：任一本贡献 ≤2 条的跨本主题 —— 总索引与 目录.md
    // 指路区分主线/散线，但归纳文件全部照常生成（散线文件正是给 grep 用的）。
    const perSource = (c) => {
      const per = new Map()
      for (const e of c.entries) per.set(e.folder, (per.get(e.folder) || 0) + 1)
      return per
    }
    const crossTopics = [...m.values()]
      .filter((c) => c.sources.size >= 2)                // 跨本的才算「归纳」
      .map((c) => {
        c.perSource = perSource(c)
        c.scattered = [...c.perSource.values()].some((n) => n <= 2)
        return c
      })
      .sort((a, b) => b.entries.length - a.entries.length)
    const mainTopics = crossTopics.filter((c) => !c.scattered)
    const scatteredTopics = crossTopics.filter((c) => c.scattered)

    // ── 渲染：归纳\ 总索引 + 每主题一份（纯本地、幂等） ──────────
    await fs.mkdir(distillDir, { recursive: true })
    // 归纳段：内容 hash 没变就复用缓存（模型钱只花在「有变化」的主题上）
    const summaries = mapFile?.summaries || {}
    let summaryCalls = 0
    const summaryCap = opts.manual ? 10 : (config.distillMaxSummary ?? 3)
    for (const c of crossTopics) {
      c.entries.sort((a, b) => String(a.time).localeCompare(String(b.time)))
      const body = c.entries.map((e) => `${e.time} · ${e.folder} · ${e.text}`).join('\n')
      const h = hashOf(body)
      const cached = summaries[c.canon]
      if (cached && cached.hash === h) { c.summary = cached.text; continue }
      if (summaryCalls >= summaryCap) { c.summary = cached?.text || null; continue }
      try {
        const text = await askTopicSummary(ctx, config, c.canon, body)
        if (text) {
          summaries[c.canon] = { hash: h, at: new Date().toISOString(), text }
          c.summary = text
          summaryCalls++
        }
      } catch { /* 单个主题归纳失败不影响别的：下轮补 */ }
    }
    await writeAtomic(
      path.join(distillDir, '.index.json'),
      JSON.stringify({ version: 1, confirmed, summaries, generatedAt: new Date().toISOString() }, null, 2),
    )
    // ── 总索引：主线 / 散线 分区（散线文件照常生成——那是给 grep 用的；
    // 总索引分区只是控制「人翻索引」时的爆炸感） ──
    const idx = [
      '# 跨对话归纳', '',
      '各对话的主题被识别成同一件事后，条目按时间线合并到这里。',
      '此目录是从各本子**派生**的：直接改这里的文件没用（下次归纳会被重生成）。', '',
    ]
    const idxRow = (c) => {
      const slug = sanitize(c.canon) || '未命名'
      const rows = [`- **${c.canon}** · ${c.entries.length} 条 · ${c.sources.size} 场对话（${[...c.sources].join('、')}）`]
      if (c.aliases.size > 1) rows.push(`  别名：${[...c.aliases].join(' / ')} → \`归纳\\${slug}.md\``)
      return rows
    }
    idx.push('## 主线（每场都聊得多的事）')
    if (mainTopics.length) for (const c of mainTopics) idx.push(...idxRow(c))
    else idx.push('- （暂无）')
    idx.push('', '## 散线（各场零星提过、合起来才成线）')
    if (scatteredTopics.length) for (const c of scatteredTopics) idx.push(...idxRow(c))
    else idx.push('- （暂无）')
    await writeAtomic(path.join(distillDir, '总索引.md'), idx.join('\n') + '\n')
    // 每主题一份（主线散线都出——散线文件给跨本参考区与 /memo 查 当时间线源）
    for (const c of crossTopics) {
      const slug = sanitize(c.canon) || '未命名'
      const out = [
        `# ${c.canon}（跨对话归纳${c.scattered ? ' · 散线' : ''}）`, '',
        `别名：${[...c.aliases].join(' / ')}　·　来自：${[...c.sources].join('、')}`, '',
      ]
      if (c.summary) out.push('## 归纳', '', c.summary, '')
      out.push('## 条目时间线（各本按时间合并，括号是来源对话）', '')
      for (const e of c.entries) out.push(`- \`${e.time}\`（${e.folder}）[${e.type}] ${e.text}`)
      await writeAtomic(path.join(distillDir, `${slug}.md`), out.join('\n') + '\n')
    }

    // 各 目录.md 尾部加「跨对话归纳」区（只列主线，散线在总索引里，指路不爆炸）
    for (const dir of dirs) {
      if (dir === distillDir) continue
      await appendDistillSection(dir, mainTopics, scatteredTopics.length)
    }

    const parts = [
      `归纳完成：主线 ${mainTopics.length} 个、散线 ${scatteredTopics.length} 个跨对话主题`,
    ]
    if (confirmedPairs) parts.push(`新确认 ${confirmedPairs} 对相似名`)
    const jevJudged = (io.jev || 0) - jevBefore
    if (jevJudged > 0) parts.push(`其中 ${jevJudged} 对由 JEV 本地判官判定（0 云端 token）`)
    if (summaryCalls) parts.push(`更新归纳段 ${summaryCalls} 个`)
    const rest = queue.length - Math.min(queue.length, cap)
    if (rest > 0) parts.push(`${rest} 对候选留到下一轮`)
    return { ok: true, msg: parts.join('，') }
  }

  // 有未确认的候选对吗（有的话才值得花钱问模型）
  function toConfirmLength(queue, confirmed) {
    return queue.filter((p) => !confirmed[p.a] && !confirmed[p.b]).length > 0
  }

  async function collectDirsWithState() {
    const out = []
    for (const ws of await resolveWorkspaces(ctx)) {
      const dir = path.join(ws.path, 'memory')
      if (existsSync(path.join(dir, '.state.json'))) out.push(dir)
    }
    return out
  }

  // ══ 阶段总览数据层（纯本地、0 模型）：整理历史栈 + 按对话与时间窗聚合 ══
  async function appendRunHistory(dir, rec) {
    try {
      await fs.mkdir(dir, { recursive: true })
      await fs.appendFile(path.join(dir, '.history.jsonl'), JSON.stringify(rec) + '\n', 'utf8')
    } catch { /* 历史栈写入失败不影响主流程 */ }
  }

  async function readRunHistory(dirs) {
    const out = []
    for (const dir of dirs) {
      const raw = await fs.readFile(path.join(dir, '.history.jsonl'), 'utf8').catch(() => '')
      if (!raw) continue
      for (const line of raw.split('\n')) {
        const s = line.trim()
        if (!s) continue
        try {
          const obj = JSON.parse(s)
          if (obj && typeof obj === 'object' && obj.at) out.push(obj)
        } catch { /* ignore broken line */ }
      }
    }
    out.sort((a, b) => String(b.at).localeCompare(String(a.at)))
    return out
  }

  async function buildBoardData(sidFilter = 'all', rangeKey = '7d') {
    const RANGE_MAP = {
      '1d': { label: '一天内', ms: 24 * 3600 * 1000 },
      '7d': { label: '一周内', ms: 7 * 24 * 3600 * 1000 },
      '30d': { label: '一个月内', ms: 30 * 24 * 3600 * 1000 },
    }
    const range = RANGE_MAP[rangeKey] ? rangeKey : '7d'
    const rangeInfo = RANGE_MAP[range]
    const nowMs = Date.now()
    const cutoffMs = nowMs - rangeInfo.ms
    const dirs = await collectDirsWithState()

    const notebooks = []
    const allWindowEntries = []
    const seenSid = new Set()

    for (const dir of dirs) {
      const st = await loadState(dir)
      for (const [sid, nb] of Object.entries(st.notebooks || {})) {
        if (!nb?.folder || nb.hidden === true || seenSid.has(sid)) continue
        seenSid.add(sid)
        const md = await fs.readFile(path.join(dir, nb.folder, '记忆.md'), 'utf8').catch(() => '')
        const parsed = parseNotebook(md)
        const validEntries = parsed.entries.filter((e) => e.text && !e.text.startsWith('⚠️ '))
        let recentCount = 0
        for (const e of validEntries) {
          const ts = parseTime(e.time)
          if (ts !== null && ts >= cutoffMs) {
            recentCount++
            allWindowEntries.push({
              time: e.time,
              ts,
              type: e.type || '事实',
              topic: e.topic || '',
              status: e.status || '',
              isStale: /^失效/.test(String(e.status || '')),
              text: e.text,
              sid,
              folder: nb.folder,
            })
          }
        }
        notebooks.push({
          sid,
          folder: nb.folder,
          title: nb.title || nb.folder,
          what: parsed.profile?.what || nb.profile?.what || '',
          totalEntries: validEntries.length,
          recentCount,
          updatedAt: nb.updatedAt || '',
        })
      }
    }

    notebooks.sort((a, b) => (b.recentCount - a.recentCount) || String(b.updatedAt).localeCompare(String(a.updatedAt)))

    const activeSid = sidFilter && sidFilter !== 'all' && notebooks.some((n) => n.sid === sidFilter) ? sidFilter : 'all'
    const scopedEntries = (activeSid === 'all' ? allWindowEntries : allWindowEntries.filter((e) => e.sid === activeSid))
      .sort((a, b) => b.ts - a.ts)

    // 1. 主题聚簇
    const topicMap = new Map()
    for (const e of scopedEntries) {
      const key = e.topic || '未归类'
      if (!topicMap.has(key)) {
        topicMap.set(key, { topic: key, count: 0, decisions: 0, dialogs: new Set(), latestTime: e.time, latestTs: e.ts, entries: [] })
      }
      const g = topicMap.get(key)
      g.count++
      if (e.type === '决定' && !e.isStale) g.decisions++
      g.dialogs.add(e.folder)
      if (e.ts > g.latestTs) { g.latestTs = e.ts; g.latestTime = e.time }
      g.entries.push(e)
    }
    const topics = [...topicMap.values()]
      .map((g) => ({ ...g, dialogs: [...g.dialogs] }))
      .sort((a, b) => (b.count - a.count) || (b.latestTs - a.latestTs))

    // 2. 关键节点（决定 / 进展 / 教训 / 计划，排除已失效）
    const HIGHLIGHT_TYPES = new Set(['决定', '进展', '教训', '计划'])
    const highlights = scopedEntries.filter((e) => !e.isStale && HIGHLIGHT_TYPES.has(e.type)).slice(0, 50)

    // 3. 整理记录栈（按时间倒序）
    const allHistory = await readRunHistory(dirs)
    const scopedHistoryAll = activeSid === 'all' ? allHistory : allHistory.filter((h) => h.sid === activeSid)
    const history = scopedHistoryAll.filter((h) => {
      const t = Date.parse(h.at)
      return !Number.isNaN(t) && t >= cutoffMs
    })

    // 4. 纯本地概览统计与一句话导语
    const activeNotebooks = new Set(scopedEntries.map((e) => e.sid)).size
    const decisionCount = scopedEntries.filter((e) => !e.isStale && e.type === '决定').length
    const progressCount = scopedEntries.filter((e) => !e.isStale && e.type === '进展').length
    const lessonCount = scopedEntries.filter((e) => !e.isStale && e.type === '教训').length
    const scopeNotebook = activeSid === 'all' ? null : notebooks.find((n) => n.sid === activeSid)
    const scopeLabel = scopeNotebook ? scopeNotebook.folder : '全部对话'

    const topNames = topics.filter((t) => t.topic !== '未归类').slice(0, 3).map((t) => `「${t.topic}」`)
    let headline = ''
    if (!scopedEntries.length) {
      headline = `${rangeInfo.label}，${scopeLabel} 暂无新增记忆条目（可以切换更长时间范围，或点浮球「整理一次」更新）。`
    } else {
      const parts = [
        activeSid === 'all'
          ? `${rangeInfo.label}在 ${activeNotebooks} 个对话里共记录 ${scopedEntries.length} 条记忆`
          : `${rangeInfo.label}在《${scopeLabel}》共记录 ${scopedEntries.length} 条记忆`,
      ]
      if (topNames.length) parts.push(`重心集中在 ${topNames.join('、')}`)
      if (decisionCount > 0) parts.push(`拍板 ${decisionCount} 项决定`)
      else if (progressCount > 0) parts.push(`推进 ${progressCount} 项进展`)
      headline = parts.join('，') + '。'
    }

    return {
      ok: true,
      generatedAt: new Date(nowMs).toISOString(),
      range,
      rangeLabel: rangeInfo.label,
      sid: activeSid,
      scopeLabel,
      scopeWhat: scopeNotebook?.what || '',
      notebooks,
      overview: {
        totalEntries: scopedEntries.length,
        totalWindowAll: allWindowEntries.length,
        activeNotebooks,
        activeTopics: topics.length,
        decisionCount,
        progressCount,
        lessonCount,
        historyCount: history.length,
        historyAllCount: scopedHistoryAll.length,
        headline,
      },
      highlights,
      topics,
      history,
      historyAll: scopedHistoryAll.slice(0, 100),
    }
  }

  // /memo 查 <主题>（0.2.3 内部修「查不全」）：跨全部工作区、全部本子，
  // 把某主题的总量 + 分布 + 条目查全（含已确认别名的折叠）。
  // 纯本地 0 模型；结果文本自带「共 N 条」——agent 引用这个数字才知道
  // 自己查全了没有（替代旧的外部「索引表 + 答题协议」形式）。
  // 匹配：主题名（规范名 + 别名）与查询词互含即中；兜底正文命中（无主题条目）。
  // ── 文本覆盖相似度 + 时间邻近加分（供记录阶段锚定 [出:seq] 与 resolveCite 精准定位原话） ──
  function textSim(queryText, targetText) {
    const qa = contentBasis(queryText)
    const tb = contentBasis(targetText)
    if (!qa || !tb || !qa.map.size || !tb.map.size) return 0
    let hits = 0
    for (const g of qa.map.keys()) if (tb.map.has(g)) hits++
    if (!hits) return 0
    const recall = hits / qa.map.size
    const dice = (2 * hits) / (qa.map.size + tb.map.size)
    return 0.7 * recall + 0.3 * dice
  }

  function timeProximityBonus(entryTime, eventTime) {
    if (!entryTime || !eventTime) return 0
    if (entryTime === eventTime) return 0.25
    const t1 = parseTime(entryTime)
    const t2 = parseTime(eventTime)
    if (t1 === null || t2 === null) return 0
    const diffMin = Math.abs(t1 - t2) / 60000
    if (diffMin <= 2) return 0.2
    if (diffMin <= 10) return 0.1
    if (diffMin <= 60) return 0.03
    return 0
  }

  function matchBestDialogLine(item, dlines, minSim = 0) {
    if (!item || !Array.isArray(dlines) || !dlines.length) return null
    let best = null
    let bestScore = -1
    let bestSim = 0
    for (const dl of dlines) {
      const sim = textSim(item.text, dl.text)
      const bonus = timeProximityBonus(item.time, dl.time)
      const score = sim + (sim > 0 ? bonus : bonus * 0.4)
      if (score > bestScore) {
        bestScore = score
        bestSim = sim
        best = dl
      }
    }
    if (!best || (minSim > 0 && bestSim < minSim)) return null
    return { line: best, sim: bestSim, score: bestScore }
  }

  function extractCiteContext(fullText, matchIndex, prevEnd) {
    const before = fullText.slice(prevEnd, matchIndex)
    const cleaned = before.replace(/\[引[:：][^\]]*\]/g, ' ').trim()
    if (!cleaned) return ''
    const segs = cleaned.split(/[\n。！？!?；;]+/).map((s) => s.trim()).filter(Boolean)
    const tail = segs.length ? segs[segs.length - 1] : cleaned
    if (tail.length < 10 && segs.length >= 2) return (segs[segs.length - 2] + ' ' + tail).slice(-140)
    return tail.slice(-140)
  }

  // ══ 引用定位：解析模型答话里的 [引:对话名｜主题] → 精准回原对话定位单条原话 ══
  // 纯本地、0 模型；同时兼容半角 | 与全角 ｜，只返回命中的那一条原话（不附带上下两条上下文）。
  async function resolveCite(text) {
    const dirs = await collectDirsWithState()
    if (!dirs.length) return { ok: false, error: '还没有 memory/，先打一次 /memo 再使用引用定位' }
    const rawText = String(text || '')
    const markers = [...rawText.matchAll(/\[引[:：]([^\]|｜]+?)(?:[|｜]([^\]|｜]*))?\]/g)]
    if (!markers.length) return { ok: false, error: '没找到 [引:对话名｜主题] 引用标记（模型可能没标，或贴的不是带引用的答话）' }

    const folderIndex = new Map()
    for (const dir of dirs) {
      const st = await loadState(dir)
      for (const [sid, nb] of Object.entries(st.notebooks || {})) {
        if (!nb?.folder || nb.hidden === true) continue
        folderIndex.set(nb.folder, { dir, sid, folder: nb.folder, title: nb.title || nb.folder })
      }
    }
    const norm = (x) => String(x || '').trim().toLowerCase()
    const extractDialogLine = (ev) => {
      if (!ev) return null
      if (ev.type === 'user/message') {
        const kind = ev.data?.source?.kind
        if (kind && !USER_KINDS.has(kind)) return null
        const t = messageText(ev.data).trim()
        if (!t) return null
        const time = fmtTime(ev.time)
        return { seq: ev.seq, time, text: t, formatted: `[${time}] 你：${t.slice(0, 600)}` }
      }
      if (ev.type === 'assistant/message') {
        const t = messageText(ev.data?.message).trim()
        if (!t) return null
        const time = fmtTime(ev.time)
        return { seq: ev.seq, time, text: t, formatted: `[${time}] 我：${t.slice(0, 600)}` }
      }
      return null
    }

    const sessionCache = new Map()
    const loadDialogLines = async (sid) => {
      if (sessionCache.has(sid)) return sessionCache.get(sid)
      const sq = getSessionQuery(ctx)
      const snap = sq ? await sq.readSession(sid).catch(() => null) : null
      const events = (snap && snap.events) || []
      const dlines = []
      const bySeq = new Map()
      for (const ev of events) {
        const dl = extractDialogLine(ev)
        if (!dl) continue
        dlines.push(dl)
        bySeq.set(dl.seq, dl)
      }
      const res = { loaded: !!snap, dlines, bySeq }
      sessionCache.set(sid, res)
      return res
    }

    const cites = []
    let prevEnd = 0
    for (const m of markers) {
      const dialog = m[1].trim()
      const topic = (m[2] || '').trim()
      const citeCtx = extractCiteContext(rawText, m.index, prevEnd)
      prevEnd = m.index + m[0].length

      const entry = { dialog, topic, found: false, original: '', time: '', topicUsed: '', note: '' }
      const dLow = norm(dialog)
      const hit = folderIndex.get(dialog)
        || [...folderIndex.values()].find((v) => norm(v.folder) === dLow || norm(v.title) === dLow)
        || [...folderIndex.values()].find((v) => norm(v.folder).includes(dLow) || dLow.includes(norm(v.folder)) || norm(v.title).includes(dLow))
      if (!hit) { entry.note = '找不到这场对话的本子（对话名对不上）'; cites.push(entry); continue }

      const md = await fs.readFile(path.join(hit.dir, hit.folder, '记忆.md'), 'utf8').catch(() => '')
      const ents = parseNotebook(md).entries
      if (!ents.length) { entry.note = '这场对话的记忆本目前是空的'; cites.push(entry); continue }

      const tLow = norm(topic)
      let cands = ents
      let topicMatched = !tLow
      if (tLow) {
        const exact = ents.filter((e) => e.topic && norm(e.topic) === tLow)
        const partial = exact.length ? exact : ents.filter((e) => e.topic && (norm(e.topic).includes(tLow) || tLow.includes(norm(e.topic))))
        if (partial.length) {
          cands = partial
          topicMatched = true
        }
      }

      // 优先结合 [引:...] 前面的原句语境挑最匹配的条目，不再盲目只取最新一条
      let picked = null
      const matchQuery = topicMatched ? citeCtx : [citeCtx, topic].filter(Boolean).join(' ')
      if (matchQuery) {
        const scored = cands.map((e) => ({
          e,
          sim: textSim(matchQuery, e.text),
          hasSeq: Number.isInteger(e.fromSeq) ? 1 : 0,
        }))
        scored.sort((a, b) => {
          if (Math.abs(b.sim - a.sim) > 0.02) return b.sim - a.sim
          if (b.hasSeq !== a.hasSeq) return b.hasSeq - a.hasSeq
          return String(b.e.time).localeCompare(String(a.e.time))
        })
        if (topicMatched) {
          picked = scored[0]?.e || null
        } else if (scored[0] && scored[0].sim >= 0.1) {
          picked = scored[0].e
        } else {
          entry.note = `本子里找不到「${topic}」主题，且正文未匹配到相关条目`
          cites.push(entry)
          continue
        }
      } else {
        // 用户只贴了孤立的 [引:对话名｜主题]（无前文语境）
        if (!topicMatched) {
          entry.note = `本子里找不到「${topic}」主题（贴上带引用的原句可提高命中率）`
          cites.push(entry)
          continue
        }
        const withSeq = cands.filter((e) => Number.isInteger(e.fromSeq))
        const pool = withSeq.length ? withSeq : cands
        picked = [...pool].sort((a, b) => String(b.time).localeCompare(String(a.time)))[0] || null
      }

      if (!picked) {
        entry.note = '这场对话里没有找到相关条目'
        cites.push(entry)
        continue
      }

      entry.time = picked.time
      entry.topicUsed = picked.topic || topic
      entry.found = true

      const sess = await loadDialogLines(hit.sid)
      if (!sess.loaded || !sess.dlines.length) {
        entry.original = picked.text
        entry.note = '原对话日志已不在（可能被清理），展示记忆条目本身'
        cites.push(entry)
        continue
      }

      const bySeq = Number.isInteger(picked.fromSeq) ? sess.bySeq.get(picked.fromSeq) : null
      if (bySeq) {
        const seqSim = textSim(picked.text, bySeq.text)
        if (seqSim >= 0.12) {
          entry.original = bySeq.formatted
          entry.note = `已定位到原对话第 ${bySeq.seq} 号事件`
        } else {
          // 兼容旧版误锚定（旧版按段内下标取 dseqs[k]）：按条目正文+时间在原对话里校正找回真正原话
          const rescued = matchBestDialogLine(picked, sess.dlines, 0.15)
          if (rescued) {
            entry.original = rescued.line.formatted
            entry.note = `已定位到原对话第 ${rescued.line.seq} 号事件`
          } else if (timeProximityBonus(picked.time, bySeq.time) >= 0.2) {
            entry.original = bySeq.formatted
            entry.note = `已定位到原对话第 ${bySeq.seq} 号事件`
          } else {
            entry.original = picked.text
            entry.note = '原对话里未精确对上原话，展示记忆条目本身'
          }
        }
      } else {
        const rescued = matchBestDialogLine(picked, sess.dlines, 0.18)
        if (rescued) {
          entry.original = rescued.line.formatted
          entry.note = `已按时间与内容定位到原对话第 ${rescued.line.seq} 号事件`
        } else {
          entry.original = picked.text
          entry.note = '该条目无出处锚点且未在原对话精确匹配，展示记忆条目本身'
        }
      }
      cites.push(entry)
    }
    return { ok: true, cites }
  }

  async function memoQuery(q, config) {
    const dirs = await collectDirsWithState()
    if (!dirs.length) return '还没有 memory/，先打一次 /memo 再查'
    const query = String(q || '').trim()
    if (!query) return '用法：/memo 查 <主题名>'
    const qLow = query.toLowerCase()

    // 已确认的别名映射（归纳层落在 dirs[0] 下，跟 runDistill 写的位置一致）
    let canonMap = new Map()
    try {
      const di = JSON.parse((await fs.readFile(path.join(dirs[0], '归纳', '.index.json'), 'utf8')).replace(/^\uFEFF/, ''))
      for (const [a, c] of Object.entries(di.confirmed || {})) canonMap.set(a, c)
    } catch { /* 归纳层还没跑过：不带别名折叠查，功能照旧 */ }
    const canonOf = (name) => {
      let cur = name
      for (let g = 0; g < 10 && canonMap.has(cur); g++) cur = canonMap.get(cur)
      return cur
    }

    // 收集：各工作区各本子的有主题条目按规范名归堆
    const groups = new Map()   // canon → { names:Set, per:Map<本名, 条目[]>, total }
    const untaggedHits = []
    let bookCount = 0
    for (const dir of dirs) {
      const st = await loadState(dir)
      for (const [, nb] of Object.entries(st.notebooks)) {
        if (!nb?.folder || nb.hidden === true) continue
        bookCount++
        const md = await fs.readFile(path.join(dir, nb.folder, '记忆.md'), 'utf8').catch(() => '')
        for (const e of parseNotebook(md).entries) {
          if (!e.topic) {
            if (query.length >= 2 && e.text.toLowerCase().includes(qLow)) untaggedHits.push({ ...e, _from: nb.folder })
            continue
          }
          const c = canonOf(e.topic)
          if (!groups.has(c)) groups.set(c, { names: new Set(), per: new Map(), total: 0 })
          const g = groups.get(c)
          g.names.add(e.topic)
          if (!g.per.has(nb.folder)) g.per.set(nb.folder, [])
          g.per.get(nb.folder).push(e)
          g.total++
        }
      }
    }

    // 工具流水也算「查全」的一部分：查「bash」这种只活在工具流水里的词全靠它。
    // 口径：工具名命中（读 state 的聚合表，快）∪ 流水行正文命中（读文件，准）。
    const toolHits = []
    for (const dir of dirs) {
      const st2 = await loadState(dir)
      for (const [, nb2] of Object.entries(st2.notebooks || {})) {
        if (!nb2?.folder || nb2.hidden === true) continue
        const stats = nb2.toolStats || {}
        const nameHits = Object.entries(stats).filter(([n]) => n.toLowerCase().includes(qLow))
        const tmd = await fs.readFile(path.join(dir, nb2.folder, '工具.md'), 'utf8').catch(() => '')
        const archMd = await fs.readFile(path.join(dir, nb2.folder, '工具-归档.md'), 'utf8').catch(() => '')
        const allToolLines = [
          ...(archMd ? archMd.split('\n') : []),
          ...(tmd ? tmd.split('\n') : []),
        ]
        const lineHits = allToolLines
          .filter((l) => /^\[/.test(l.trim()) && l.toLowerCase().includes(qLow))
          .slice(-30)
        if (nameHits.length || lineHits.length) toolHits.push({ folder: nb2.folder, nameHits, lineHits })
      }
    }

    // 主题名命中：规范名或任一别名与查询词互含（大小写不敏感；查询「工具」→「工具调用」）
    const hit = [...groups.entries()]
      .filter(([, g]) => [...g.names].some((n) => {
        const nl = n.toLowerCase()
        return nl.includes(qLow) || (nl.length >= 2 && qLow.includes(nl))
      }))
      .map(([, g]) => g)
      .sort((a, b) => b.total - a.total)
    if (!hit.length && !untaggedHits.length && !toolHits.length) {
      return `「${query}」：跨 ${bookCount} 本、${groups.size} 个主题里没有同名，正文和工具流水也没有提到。记过的事不在记忆里——别凭印象补。`
    }

    const parts = [`「${query}」跨对话查全（覆盖 ${dirs.length} 个工作区、${bookCount} 本${canonMap.size ? '，别名已折叠' : ''}）：`]
    let listed = 0
    const LIST_CAP = 30    // 列全有上限，总量数字不受影响（报数永远是真的）
    for (const g of hit.slice(0, 3)) {
      const aliasLine = g.names.size > 1 ? `（别名：${[...g.names].join(' / ')}）` : ''
      parts.push('', `【${g.names.size > 1 ? [...g.names][0] : [...g.names][0]}${aliasLine}】共 ${g.total} 条，分布在 ${g.per.size} 个对话：`)
      for (const [book, list] of g.per) {
        parts.push(`- 《${book}》（${list.length} 条）`)
        for (const e of list) {
          if (listed < LIST_CAP) { parts.push(`  [${e.time}] [${e.type}] ${e.text}`); listed++ }
        }
      }
      if (g.per.size >= 2) parts.push(`时间线合并文件：memory/归纳/${sanitize(canonOf([...g.names][0])) || '未命名'}.md`)
    }
    if (hit.length > 3) parts.push('', `（另有 ${hit.length - 3} 个相近主题未展开：${hit.slice(3, 6).map((g) => [...g.names][0]).join('、')}…）`)
    const capNote = LIST_CAP < (hit.reduce((a, g) => a + g.total, 0))
      ? `（明细列到前 ${LIST_CAP} 条；各组的「共 N 条」总数是准的，作答引用总数即可）` : ''
    if (toolHits.length) {
      parts.push('', `工具调用流水（memory\\<对话名>\\工具.md）：${toolHits.length} 本命中`)
      for (const t of toolHits.slice(0, 3)) {
        if (t.nameHits.length) {
          const line = t.nameHits.map(([n, s]) => `${n} ×${s.calls}（失败 ${s.fails}，最近 ${s.last}）`).join(' · ')
          parts.push(`- 《${t.folder}》：${line}`)
        }
        for (const l of t.lineHits.slice(-3)) parts.push(`  ${l.trim()}`)
      }
    }
    if (untaggedHits.length) {
      parts.push('', `另有 ${untaggedHits.length} 条尚未打主题的正文提到「${query}」（待下次 /memo 归位）：`)
      for (const e of untaggedHits.slice(0, 5)) parts.push(`  - 《${e._from}》 [${e.time}] [${e.type}] ${e.text}`)
      if (untaggedHits.length > 5) parts.push(`  …（余 ${untaggedHits.length - 5} 条不列）`)
    }
    if (hit.length || untaggedHits.length) parts.push(capNote ? capNote : '以上即该主题的全部条数，作答注明「N/N 条已覆盖」。')
    else parts.push('（命中来自工具流水，不是记忆条目；要别的再换个词查）')
    return parts.join('\n')
  }

  // 目录.md 尾部「跨对话归纳」区（幂等替换；只列主线，散线在总索引里）
  async function appendDistillSection(dir, mainTopics, scatteredCount) {
    const file = path.join(dir, '目录.md')
    let lines = (await fs.readFile(file, 'utf8').catch(() => '')).split('\n')
    const at = lines.findIndex((l) => l.trim() === '## 跨对话归纳')
    if (at >= 0) lines = lines.slice(0, at)
    lines.push('## 跨对话归纳', '')
    if (mainTopics.length) {
      for (const c of mainTopics.slice(0, 20)) {
        lines.push(`- **${c.canon}**：${c.sources.size} 场对话、${c.entries.length} 条 → \`归纳\\${sanitize(c.canon) || '未命名'}.md\``)
      }
      if (mainTopics.length > 20) lines.push(`- …（共 ${mainTopics.length} 个主线，全表见 归纳\\总索引.md）`)
    } else {
      lines.push('- （暂无跨对话主线主题）')
    }
    if (scatteredCount) {
      lines.push(`- 散线 ${scatteredCount} 个（各场零星、合起来成线）：全表见 \`归纳\\总索引.md\`「散线」区`)
    }
    lines.push('这是派生视图：改本子的条目后下次归纳会重新生成；直接改这里没用。')
    lines.push('查某主题的全量跨对话条目：打 `/memo 查 <主题名>`（跨全部工作区查全并报总数；合并/并筐也会自动带上其他本的参考，新条目随之归到统一主题名）。')
    await writeAtomic(file, lines.join('\n').replace(/\n{3,}/g, '\n\n') + '\n')
  }

  // 确认提示词：一次问 N 对「这两个主题是不是同一件事」
  // 保守口径写进提示词：拿不准一律 false（并错了比漏了伤：主题名
  // 一合，读者按老名就找不到了）
  async function askConfirmTopics(ctx, config, pairs, canonMap) {
    const route = resolveRoute(ctx, config, 'merge', await ensureHostModels(ctx))
    const samples = (canon) => {
      const c = canonMap.get(canon)
      const list = c ? c.entries : []
      return list.slice(0, 3).map((e) => `   - [${e.time}]（${e.folder}）${e.text}`).join('\n')
    }
    // ── 0.3.4（移植自 0.3.0）：判断器三档 ·· llm（默认，同 0.3.3）/ jev（先本地 JEV）/ off（全关）··
    // off：不花任何判断——既不问大模型也不问 JEV，纯本地同名归堆直接返回空。
    // （distillMaxConfirm 管「问几对」、judgeMode 管「问谁」，两个旋钮正交。）
    if ((config.judgeMode || 'llm') === 'off') return []
    // ── 0.3.4：judgeMode=jev 时先让本地 JEV 判官过一遍 ──────────────
    // 判断类调用（「这两个主题是不是同一件事」）恰好是 JEV 的 noul 题型：
    // 一次 prefill 出校准概率，0 云端 token。JEV 只出「是不是」，不出名字——
    // 所以敢判的对，canonical 取两条线索里条目多的那个（等价 LLM 的「用使用最多的名字」）。
    // 双侧门控：true 概率 ≥ 门槛 → 判是；false 概率 ≥ 门槛 → 判否（也 0 token、不问 LLM）；
    // 两侧都低于门槛 → 这一对回退 LLM；JEV 服务没起/出错 → 没判过的 + 拿不准的整批回退 LLM。
    if ((config.judgeMode || 'llm') === 'jev') {
      const out = []
      const left = []
      for (let i = 0; i < pairs.length; i++) {
        const p = pairs[i]
        let r = null
        try {
          const st = `主题A「${p.a}」最近：${samples(p.a).replace(/\n/g, '；').trim()}\n主题B「${p.b}」最近：${samples(p.b).replace(/\n/g, '；').trim()}`
          r = await jevDecide({ kind: 'noul', state: st, question: `主题A「${p.a}」和主题B「${p.b}」讲的是同一件事吗？拿不准一律回答 false。` })
        } catch {
          // 服务没起/超时：这一对 + 后面没判的都留给 LLM（宁可回退，不能漏判）
          left.push(...pairs.slice(i)); break
        }
        const pTrue = r?.probs?.true ?? 0
        const pFalse = r?.probs?.false ?? 0
        const th = config.jevMinProb ?? 0.6
        if (pTrue >= th) {
          // JEV 敢判「是」：canonical 取条目多的名字
          const na = (canonMap.get(p.a)?.entries || []).length
          const nb = (canonMap.get(p.b)?.entries || []).length
          out.push({ pair: p, canonical: nb > na ? p.b : p.a })
          io.jev = (io.jev || 0) + 1   // 仪表：本轮 JEV 代判了几对（0 云端 token）
        } else if (pFalse >= th) {
          // JEV 敢判「不是」：两边都没条目可并 → 什么都不做，也不再花钱问 LLM
          io.jev = (io.jev || 0) + 1
        } else {
          left.push(p)   // 中间地带拿不准：留给 LLM（保守口径不变）
        }
      }
      if (left.length === 0) return out   // 全由 JEV 判完（含 0 对可判的情况）
      // 剩下的（拿不准的 / 服务挂掉的）走 LLM 老路，JEV 已判定的直接合上
      const obj = await askConfirmTopicsLLM(ctx, route, left, samples)
      const byIndex = new Map((Array.isArray(obj?.answers) ? obj.answers : []).map((a) => [a?.i, a]))
      const out2 = []
      left.forEach((p, i) => {
        const a = byIndex.get(i + 1)
        if (a?.same && a?.canonical) out2.push({ pair: p, canonical: String(a.canonical).trim() })
      })
      return [...out, ...out2]
    }
    const user = [
      '下面给你几对「可能是同一件事的两个主题名」，每对附两头的样条目。逐对判断：',
      ...pairs.map((p, i) =>
        `【${i + 1}】A「${p.a}」：\n${samples(p.a)}\n　B「${p.b}」：\n${samples(p.b)}`),
      '对每一对回答：same = 是否同一件事（拿不准一律 false，宁可少并）；',
      'canonical = 统一后用的名字（同一件事就取两条线索里更像「用户原话/使用次数多」的那个，不造新词；不是同一件事就留空）。',
      '只输出 JSON：{"answers":[{"i":1,"same":true,"canonical":"记忆插件"},{"i":2,"same":false}]}',
    ].join('\n')
    const obj = await callModel(ctx, route,
      '你在给记忆账本做跨对话的主题归堆。保守判断：证据不足就 same=false。', user)
    const byIndex = new Map((Array.isArray(obj?.answers) ? obj.answers : []).map((a) => [a?.i, a]))
    const out = []
    pairs.forEach((p, i) => {
      const a = byIndex.get(i + 1)
      if (a?.same && a?.canonical) out.push({ pair: p, canonical: String(a.canonical).trim() })
    })
    return out
  }

  // JEV 判官（0.3.4 移植自 0.3.0）：POST 到本地 jev_judge.py 的 /decide。
  // 出的是校准概率不是文本，只用来做「判断」；生成（起主题名/归纳段/记录）
  // 仍归 LLM。服务没起/超时就抛错，调用方 catch 后回退 LLM——绝不阻塞整理。
  async function jevDecide(body) {
    const ep = (config.jevEndpoint || 'http://127.0.0.1:8642').replace(/\/$/, '')
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), config.jevTimeoutMs || 60000)
    try {
      const res = await fetch(ep + '/decide', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      })
      if (!res.ok) throw new Error(`JEV /decide 返回 ${res.status}`)
      const r = await res.json()
      if (!r?.ok) throw new Error(`JEV 判官报错：${String(r?.error || '未知').slice(0, 120)}`)
      return r
    } finally { clearTimeout(timer) }
  }

  // JEV 兜底（0.3.4）：judgeMode=jev 时拿不准的对 / 服务没起的那批，
  // 走这里的老路 LLM 确认（提示词与纯 LLM 路径完全相同，口径不变）。
  // 单独抽出来是为了让 JEV 分支和 LLM 分支共用一份提示词，避免两边写漂。
  async function askConfirmTopicsLLM(ctx, route, pairs, samples) {
    const user = [
      '下面给你几对「可能是同一件事的两个主题名」，每对附两头的样条目。逐对判断：',
      ...pairs.map((p, i) =>
        `【${i + 1}】A「${p.a}」：\n${samples(p.a)}\n　B「${p.b}」：\n${samples(p.b)}`),
      '对每一对回答：same = 是否同一件事（拿不准一律 false，宁可少并）；',
      'canonical = 统一后用的名字（同一件事就取两条线索里更像「用户原话/使用次数多」的那个，不造新词；不是同一件事就留空）。',
      '只输出 JSON：{"answers":[{"i":1,"same":true,"canonical":"记忆插件"},{"i":2,"same":false}]}',
    ].join('\n')
    return callModel(ctx, route,
      '你在给记忆账本做跨对话的主题归堆。保守判断：证据不足就 same=false。', user)
  }

  // 归纳段提示词：跨本时间线 → 3~5 句「这件事经历了什么」。
  // 不走 callModel（它要 JSON），直接流式收正文。
  async function askTopicSummary(ctx, config, canon, bodyText) {
    const route = resolveRoute(ctx, config, 'merge', await ensureHostModels(ctx))
    let text = ''
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), config.callTimeoutMs)
    const stream = (getLlm(ctx)?.stream || (() => { throw new Error('宿主 llm 服务未就绪') })).call(getLlm(ctx), {
      provider: route.provider,
      model: route.model,
      system: '把给定的跨对话时间线压缩成 3~5 句归纳段：这件事从哪起、经过什么阶段、现在定在哪。只依据原文，不补充编造；时间照抄条目里给的。只输出正文。',
      messages: [{ role: 'user', content: [{ type: 'text', text: `【主题】${canon}\n${bodyText.slice(0, 8000)}` }] }],
      maxTokens: 1200,
      temperature: 0.3,
      signal: controller.signal,
    })
    try {
      for await (const chunk of stream) {
        if (chunk.type === 'text-delta') text += chunk.text
        else if (chunk.type === 'finish' && (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted')) {
          throw new Error(chunk.reason?.failure?.message || `模型返回 ${chunk.reason?.kind}`)
        }
      }
    } finally {
      clearTimeout(timer)
    }
    return text.trim() || null
  }

  const ok = (text) => ({ kind: 'success', text })
  const err = (text) => ({ kind: 'error', text })
}
