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

import { existsSync, readFileSync, rmSync } from 'node:fs'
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
const INCOGNITO_CWD = '/incognito/'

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

// ── 从事件流收集 seq 之后的增量文本（poll 用）──────────────────────────
// assistant/chunk 的 text-delta 按事件 seq 排序；fromSeq = 已消费到的序号。
function collectChunkDelta(events, fromSeq) {
  let text = ''
  let lastSeq = fromSeq
  for (const event of events) {
    if (event.type !== 'assistant/chunk' || event.seq <= fromSeq) continue
    lastSeq = event.seq
    const chunk = event.data?.chunk
    if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
  }
  return { text, lastSeq }
}

export function apply(ctx) {
  const agents = ctx.get('agents')
  const agentPresets = ctx.get('agentPresets')
  const connection = ctx.get('connection')
  if (agents === undefined || agentPresets === undefined || connection === undefined) return

  // 无痕会话注册表：sessionId -> { handle, agent, cwd, busy }
  // handle 保持存活（不 dispose），close 时才焚毁。
  const sessions = new Map()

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
    // 模型选择：RPC 直连没有父会话可继承，取 host 级默认模型
    // （agentDefaultModel 服务；缺失则保持 undefined，prompt 装配会用部署默认）
    const defaults = ctx.get('agentDefaultModel')
    const selection = {
      current: defaults !== undefined && typeof defaults.currentSelection === 'function'
        ? defaults.currentSelection()
        : undefined,
      assembled: undefined,
    }
    const setup = async (childCtx) => {
      installModelSelection(childCtx, selection)
      // approval 钉死 never：子 agent 不弹审批，权限内干活或直接报受限
      childCtx.agent.session.append('approval/policy', { policy: 'never', source: 'delegation' })
      await agentPresets.mount(childCtx, FORK_PRESET)
    }
    const handle = await agents.create({
      sessionId,
      meta: {
        origin: 'subagent',
        agentPreset: FORK_PRESET,
        cwd,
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
    try {
      entry.agent.followup(userMessage(text))
      await Promise.race([
        entry.agent.whenIdle(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('子 agent 执行超时（90s）')), SEND_TIMEOUT_MS)),
      ])
      const output = finalAssistantOutput(entry.agent.session.events)
      return ok({ output })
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
    const delta = collectChunkDelta(entry.agent.session.events, fromSeq)
    return ok(delta)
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
  const disposeIntercept = connection.rpc.intercept(
    '/api',
    (endpoint) => endpoint.startsWith(RPC_PREFIX),
    async (endpoint, payload) => {
      const method = endpoint.slice(RPC_PREFIX.length)
      try {
        switch (method) {
          case 'open': return await handleOpen(payload)
          case 'send': return await handleSend(payload)
          case 'poll': return await handlePoll(payload)
          case 'close': return await handleClose(payload)
          default: return err('not-found', `unknown method: ${method}`)
        }
      } catch (error) {
        return err('internal', error instanceof Error ? error.message : String(error))
      }
    },
    { authority: 'loopback' },
  )

  ctx.effect(() => () => {
    disposeIntercept()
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
