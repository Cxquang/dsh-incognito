// dsh-incognito —— 无痕会话（fork-incognito RPC）
//
// 从 fork_benn 工具改造而来。fork_benn 已退役：
//   - 不再注册主 agent 工具（无痕会话不走主 agent，磁盘零痕迹）
//   - 改为 host 端 RPC endpoint（/api/fork-incognito/*），前端直接驱动
//
// 无痕会话全链路绕过主会话：
//   前端加号 → commandUi 入口 → rpc open  → 创建 fork 子 agent（独立 preset）
//   前端输入 → rpc send   → followup → 回复（poll 轮询增量 → 前端流式）
//   前端关闭 → rpc close  → dispose + 会话目录焚毁
//
// 主会话：零消息、零工具调用、零记录。子会话：close 时目录删除。
//
// 实现要点（沿用 fork_benn 已验证逻辑）：
//   - agents.create + setup 挂 fork preset（不继承父预设，无 persona）
//   - installModelSelection：给子 agent 挂模型选择（system-prompt 装配需要）
//   - userMessage 必须是 part 数组（字符串会让 agent 内部崩）
//   - followup + whenIdle + 90s 超时
//   - burnSession：延迟重试删子会话目录（删太早会被 flush 写回，实测踩过）
//   - role 提示词：~/.dsh/.benn_roles/{role}.md，不存在则忽略
//
// 零外部依赖：只 import node 内置模块。依赖注入：agents / agentPresets / connection。

import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

export const name = 'dsh-incognito'
export const inject = ['agents', 'agentPresets', 'connection']

const ROLES_DIR = process.env.HOME + '/.dsh/.benn_roles'
const FORK_PRESET = 'fork'
const RPC_PREFIX = 'fork-incognito/'
const SEND_TIMEOUT_MS = 90_000
// 无痕会话专用工作目录：cwd='/incognito/' 经 projectKey 规则产生
// '--incognito--'，与正常会话目录完全隔离——open 时整目录清空，
// 刷新/重启残留一次清干净，且不误删正常会话。
// 必须是真实存在的绝对路径（本版 DSH 的 working-directory 会校验并拒绝不存在的目录）
const INCOGNITO_CWD = join(tmpdir(), 'dsh-incognito')

// ── 不留痕：用后即焚子会话 ────────────────────────────────────────────────
// DSH 的 session log 是唯一事实源，所有 agent 会话都会持久化到
// $DSH_HOME/sessions/<projectKey(cwd)>/<sessionId>/；无痕会话关闭时主动
// 删除子会话目录。projectKey 复刻自 dsh-session-persistence-jsonl（转义
// 规则一致，删得准）。
function encodeSegmentChar(ch, code) {
  if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) return ch
  return '~' + code.toString(16).toUpperCase().padStart(4, '0')
}
function projectKey(cwd) {
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else {
      readable += encodeSegmentChar(ch, code)
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}
function burnSession(sessionId, cwd) {
  const dir = `${process.env.HOME}/.dsh/sessions/${projectKey(cwd)}/${sessionId}`
  // 延迟 + 确认重试：子会话事件在 dispose 后可能仍在 flush 写盘，
  // 删太早会被写回（实测踩过）。300ms 后删，删不掉每 400ms 重试，最多 3 次。
  let attempts = 0
  const tryBurn = () => {
    try {
      rmSync(dir, { recursive: true, force: true })
      if (attempts < 3 && existsSync(dir)) {
        attempts += 1
        setTimeout(tryBurn, 400)
      }
    } catch {
      // 删不掉不阻塞主流程；最多在磁盘留个空壳
    }
  }
  setTimeout(tryBurn, 300)
}

// ── 复刻 installModelSelection（@deepseek-ai/dsh-agent/model-selection）──────
// 给子 agent 的 ctx 挂上模型选择：system-prompt 装配时注入 {{provider}}/{{model}}
// 变量（没有它 deployment:persona 的 {{model}} 无值，prompt 装配直接失败），
// agent/request 时把 provider/model 写进请求配置。selection = { current, assembled }。
function installModelSelection(agentCtx, selection) {
  const disposeAssembly = agentCtx.on('system-prompt/assemble', async (_assembly, _context, next) => {
    const selected = selection.current
    const assembled = await next()
    selection.assembled = selected
    if (selected === undefined) return assembled
    return {
      ...assembled,
      variables: { ...assembled.variables, provider: selected.provider, model: selected.model },
    }
  })
  const disposeRequest = agentCtx.on('agent/request', async (_payload, next) => {
    const resolved = await next()
    const selected = selection.assembled
    if (selected === undefined) return resolved
    const { reasoningEffort: _inheritedEffort, ...withoutInheritedEffort } = resolved
    return {
      ...withoutInheritedEffort,
      provider: selected.provider,
      model: selected.model,
      ...(selected.reasoningEffort === undefined ? {} : { reasoningEffort: selected.reasoningEffort }),
    }
  })
  return () => {
    disposeAssembly()
    disposeRequest()
  }
}

// ── 复刻 createUserMessage（@deepseek-ai/dsh-llm）───────────────────────────
// 注意：DSH 的 user message content 必须是 part 数组（[{type:'text',text}]），
// 传字符串会让 agent 内部 content.some(...) 崩掉。
function userMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

// ── 复刻 finalAssistantOutput（@deepseek-ai/dsh-subagent）───────────────────
// 取事件流里最后一条非空 assistant/message 内容，拼成纯文本字符串
function finalAssistantOutput(events) {
  let message
  for (const event of events) {
    if (event.type === 'assistant/message') {
      const content = event.data.message.content
      if (content && content.length > 0) message = content
    }
  }
  if (message === undefined) return ''
  return message.map((part) => part.type === 'text' ? part.text : '').join('').trim()
}

// ── 单条 assistant/message 拆成「可见文本」与「思考过程」──────────────
// 一个 step 的产出在 assistant/message 的 data.message.content 里结算一次，
// block 可能是 { type:'text', text } 或 { type:'reasoning', text }
// （dsh-llm/src/types.ts:69-78）。少数适配器只把思考过程写进 data.stream 的
// 'reasoning-chunks' 记录（dsh-llm/src/assistant-stream.ts:29），content 里
// 没有 reasoning 时用它兜底。
function splitAssistantMessage(event) {
  const content = event.data?.message?.content
  let text = ''
  let reasoning = ''
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block?.type === 'text') text += block.text
      else if (block?.type === 'reasoning') reasoning += block.text
    }
  }
  if (reasoning === '') {
    const stream = event.data?.stream
    if (Array.isArray(stream)) {
      for (const record of stream) {
        if (record?.type === 'reasoning-chunks' && Array.isArray(record.texts)) reasoning += record.texts.join('')
      }
    }
  }
  return { text, reasoning }
}

// ── 从事件流收集 seq 之后的增量（poll 用）──────────────────────────────
// 本版 DSH 没有 assistant/chunk 事件：一个 step 结算一次 assistant/message，
// 按事件 seq 排序消费，文本与思考过程分别累加。
function collectChunkDelta(events, fromSeq) {
  let text = ''
  let reasoning = ''
  let lastSeq = fromSeq
  for (const event of events) {
    if (event.type !== 'assistant/message' || event.seq <= fromSeq) continue
    const parts = splitAssistantMessage(event)
    if (parts.text !== '' || parts.reasoning !== '') {
      text += parts.text
      reasoning += parts.reasoning
      lastSeq = event.seq
    }
  }
  return { text, reasoning, lastSeq }
}

export function apply(ctx) {
  const agents = ctx.get('agents')
  const agentPresets = ctx.get('agentPresets')
  const connection = ctx.get('connection')
  if (agents === undefined || agentPresets === undefined || connection === undefined) return

  // 无痕会话注册表：sessionId -> { handle, agent, cwd, busy, live }
  // handle 保持存活（不 dispose），close 时才焚毁。
  const sessions = new Map()

  // ── 实时流：agent/assistant-stream → entry.live（token 级）────────────
  // poll 读的 assistant/message 是「结算后」事件，一个 step 才落一次盘，
  // 所以只能整段蹦出来。真正的 token 级增量在 agent/assistant-stream 上：
  // 该事件按 agent scope 派发，必须 global:true 才收得到（同官方
  // dsh-api-session-controller/src/history/assistant-stream.ts:17）。
  // 累积成绝对快照（text/reasoning 全量），前端每次用快照整段替换，
  // 不依赖增量拼接，丢一次 poll 也不会错位。
  const findEntry = (agent) => {
    const byId = sessions.get(agent.session.id)
    if (byId !== undefined) return byId
    // 兜底：session.id 与创建时传入的 sessionId 若有偏差，按 agent 身份找
    for (const candidate of sessions.values()) {
      if (candidate.agent === agent) return candidate
    }
    return undefined
  }
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    const entry = findEntry(agent)
    if (entry === undefined) return
    if (frame.type === 'start') {
      entry.live = { text: '', reasoning: '', streaming: true }
      return
    }
    if (frame.type === 'end') {
      if (entry.live !== undefined) entry.live = { text: '', reasoning: '', streaming: false }
      return
    }
    if (frame.type !== 'chunk') return
    const chunk = frame.chunk
    if (entry.live === undefined) entry.live = { text: '', reasoning: '', streaming: true }
    if (chunk.type === 'text-delta') entry.live.text += chunk.text
    else if (chunk.type === 'reasoning-delta') entry.live.reasoning += chunk.text
  }, { global: true })

  // RPC 结果形状：{ ok: true, value } | { ok: false, error: { code, message, details } }
  const ok = (value) => ({ ok: true, value })
  const err = (code, message) => ({ ok: false, error: { code, message, details: {} } })

  // role 提示词：~/.dsh/.benn_roles/{role}.md，不存在则忽略
  const readRole = (role) => {
    if (!role) return ''
    try {
      return readFileSync(`${ROLES_DIR}/${role}.md`, 'utf8')
    } catch {
      return ''
    }
  }

  // 兜底清理：open 时焚毁所有遗留无痕会话（刷新页面后前端状态丢失，
  // Map 里的 handle 还在——先焚毁再建新的；host 重启后 Map 丢失的
  // 孤儿目录，靠清空整个无痕专用目录兜底，保证磁盘不残留）
  // 注意：目录名用 projectKey(INCOGNITO_CWD) 动态算——'/incognito/' 经
  // replace(/^-+/, '') 去前导连字符后是 '--incognito---'，手写会错。
  const incognitoDir = () => `${process.env.HOME}/.dsh/sessions/${projectKey(INCOGNITO_CWD)}`
  const cleanupStale = async () => {
    for (const [sessionId, entry] of sessions) {
      try { await entry.handle.dispose() } catch { /* ignore */ }
      burnSession(sessionId, entry.cwd)
      sessions.delete(sessionId)
    }
    try {
      rmSync(incognitoDir(), { recursive: true, force: true })
    } catch { /* 删不掉不阻塞 */ }
  }

  // ── open：创建无痕子 agent ────────────────────────────────────────────
  async function handleOpen(payload) {
    await cleanupStale()
    const roleText = readRole(payload?.role)
    const sessionId = randomUUID()
    // 无痕会话专用目录：与正常会话完全隔离（open 时整目录清空兜底残留）
    const cwd = INCOGNITO_CWD
    try { mkdirSync(cwd, { recursive: true }) } catch { /* 已存在或不影响后续报错 */ }
    // 模型选择：RPC 直连没有父会话可继承，取 host 级默认模型
    // （agentDefaultModel 服务；缺失则保持 undefined，prompt 装配会用部署默认）
    const defaults = ctx.get('agentDefaultModel')
    const selection = {
      current: defaults !== undefined && typeof defaults.currentSelection === 'function'
        ? defaults.currentSelection()
        : undefined,
      assembled: undefined,
    }
    const setup = async (childCtx, agent) => {
      installModelSelection(childCtx, selection)
      // approval 钉死 never：子 agent 不弹审批，权限内干活或直接报受限
      agent.session.append('approval/policy', { policy: 'never', source: 'delegation' })
      await agentPresets.mount(childCtx, FORK_PRESET)
    }
    // 本版 DSH 要求 agent 必须有 provider/model：优先用 host 默认模型，
    // 以 getter 形式传入，默认模型变更时新请求自动跟随。
    const fallback = selection.current
    const handle = await agents.create({
      sessionId,
      meta: {
        origin: 'subagent',
        agentPreset: FORK_PRESET,
        cwd,
      },
      agentOptions: fallback === undefined ? undefined : {
        provider: fallback.provider,
        model: fallback.model,
        ...(fallback.reasoningEffort === undefined ? {} : { reasoningEffort: fallback.reasoningEffort }),
      },
      setup,
    })
    sessions.set(sessionId, { handle, agent: handle.agent, cwd, busy: false })
    // 初始角色提示词（若有）：作为第一条消息喂给子 agent
    if (roleText) {
      try {
        handle.agent.followup(userMessage(roleText + '\n\n（无痕会话已开启。之后的每条消息都是用户直接输入。）'))
      } catch { /* 初始化失败不阻塞 open */ }
    }
    return ok({ sessionId })
  }

  // ── send：往无痕子 agent 发消息，等回复 ───────────────────────────────
  async function handleSend(payload) {
    const sessionId = payload?.sessionId
    const text = payload?.text
    const entry = sessions.get(sessionId)
    if (entry === undefined) return err('session-not-found', '无痕会话不存在或已焚毁')
    if (typeof text !== 'string' || text.trim() === '') return err('bad-request', '消息为空')
    if (entry.busy) return err('busy', '子 agent 回复中，稍后再发')
    entry.busy = true
    // 实时流缓冲清零：start 帧会再清一次，这里兜底防上一轮残留
    entry.live = { text: '', reasoning: '', streaming: true }
    // 本轮的起点 seq：只统计本轮新增事件，避免把上一轮的思考过程重复带回来
    const baseSeq = entry.agent.session.seq
    try {
      entry.agent.followup(userMessage(text))
      await Promise.race([
        entry.agent.whenIdle(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('子 agent 执行超时（90s）')), SEND_TIMEOUT_MS)),
      ])
      const events = entry.agent.session.snapshotEvents()
      const delta = collectChunkDelta(events, baseSeq)
      const output = delta.text.trim() !== '' ? delta.text.trim() : finalAssistantOutput(events)
      return ok({ output, reasoning: delta.reasoning.trim(), live: entry.live ?? null })
    } catch (error) {
      return err('send-failed', error instanceof Error ? error.message : String(error))
    } finally {
      entry.busy = false
    }
  }

  // ── poll：增量读取子 agent 流式输出 ───────────────────────────────────
  async function handlePoll(payload) {
    const sessionId = payload?.sessionId
    const fromSeq = typeof payload?.fromSeq === 'number' ? payload.fromSeq : 0
    const entry = sessions.get(sessionId)
    if (entry === undefined) return err('session-not-found', '无痕会话不存在或已焚毁')
    const delta = collectChunkDelta(entry.agent.session.snapshotEvents(), fromSeq)
    // live：当前 attempt 的实时快照（token 级），前端整段替换用
    return ok({ text: delta.text, reasoning: delta.reasoning, lastSeq: delta.lastSeq, live: entry.live ?? null })
  }

  // ── close：焚毁无痕子 agent ───────────────────────────────────────────
  async function handleClose(payload) {
    const sessionId = payload?.sessionId
    const entry = sessions.get(sessionId)
    if (entry === undefined) return ok({ burned: false })
    sessions.delete(sessionId)
    try { await entry.handle.dispose() } catch { /* ignore */ }
    burnSession(sessionId, entry.cwd)
    return ok({ burned: true })
  }

  // ── RPC endpoint：/api/fork-incognito/* ────────────────────────────────
  // DSH 0.2.2-rc.3：共享 RPC 通道 '/api' 已被 Gateway 占用，
  // connection.rpc.intercept('/api', ...) 会抛
  //   connection: shared RPC channel "/api" already has an interceptor
  // 引擎支持的替代是 exact Fetch route：path 精确匹配、方法命中即执行，
  // 未命中才落 interceptor（rpc-host.ts:207-251）。信封与引擎保持一致：
  //   request  { type:'client-request', rpcId, method, payload }
  //   response { type:'server-response', rpcId, result: {ok,value}|{ok:false,error} }
  // register 走 owner.effect，插件 ctx 销毁时自动注销，无需手动 dispose。
  const ROUTES = {
    open: handleOpen,
    send: handleSend,
    poll: handlePoll,
    close: handleClose,
  }
  const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

  for (const [method, handler] of Object.entries(ROUTES)) {
    connection.fetch.register({
      path: `/api/${RPC_PREFIX}${method}`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
        if (mediaType !== 'application/json') {
          return new Response('unsupported media type', { status: 415 })
        }
        let message
        try {
          message = await request.json()
        } catch {
          return new Response('invalid JSON body', { status: 400 })
        }
        const rpcId = message?.rpcId
        if (message?.type !== 'client-request' || typeof rpcId !== 'string') {
          return new Response('invalid client-request', { status: 400 })
        }
        let result
        try {
          result = await handler(message.payload)
        } catch (error) {
          result = err('internal', error instanceof Error ? error.message : String(error))
        }
        return jsonResponse({ type: 'server-response', rpcId, result })
      },
    })
  }

  ctx.effect(() => () => {
    // 插件卸载：焚毁所有存活无痕会话 + 清空专用目录
    for (const [sessionId, entry] of sessions) {
      try { entry.handle.dispose() } catch { /* ignore */ }
      burnSession(sessionId, entry.cwd)
    }
    sessions.clear()
    try {
      rmSync(incognitoDir(), { recursive: true, force: true })
    } catch { /* 删不掉不阻塞 */ }
  })
}
