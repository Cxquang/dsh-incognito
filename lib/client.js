// dsh-incognito —— 无痕会话 Client 面（浏览器 bundle）
//
// fork_benn 卡片退役，改造为「无痕会话」：
//   - 入口：加号按钮 → 官方命令菜单 → 「incognito 无痕会话」（commandUi 注册）
//   - 激活：弹出无痕卡片窗（浮窗），输入条替换为无痕输入条（composer.bar shadow）
//   - 对话：输入经 /api/fork-incognito/* RPC 直连 host 驱动 fork 子 agent，
//           完全绕过主会话——主会话零记录，磁盘零痕迹
//   - 流式：send 期间 poll 轮询增量文本，卡片窗打字机渲染
//   - 关闭：右上角按钮 → 子会话焚毁 → 粉碎动画 → 窗口消失
//
// 依赖注入：slots（composer.bar shadow）、connection（RPC）、commandUi（菜单入口）。

window.__ModuleLoader__.load({
  id: 'dsh-incognito',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports
    var React = require('react')
    var ReactDOM = require('react-dom')
    var jsx = React.createElement

    var name = 'dsh-incognito'
    var inject = ['slots', 'remote', 'connection']
    var RPC_PREFIX = 'fork-incognito/'

    // ── 样式（注入一次）──────────────────────────────────────────────
    var CSS_ID = '@dsh-incognito/incognito.css'
    var css = [
      /* 无痕输入条（替换官方输入条） */
      '.fki-bar{width:100%;max-width:var(--dsh-composer-card-max-width);margin:0 auto;padding:0 var(--dsh-composer-side-clearance) 8px;display:flex;flex-direction:column;align-items:center;}',
      '.fki-bar-badge{font-size:12px;line-height:18px;color:var(--dsw-alias-state-warn-label);background:var(--dsw-alias-state-warn-bg, rgba(180,120,0,.12));border-radius:999px;padding:1px 10px;margin-bottom:4px;}',
      '.fki-bar-card{width:100%;border:1px solid var(--dsw-alias-border-l2-darkmode-thin);background:var(--dsw-specific-input-major);box-shadow:var(--dsw-shadow-lv2);border-radius:22px;padding:10px 12px;display:flex;flex-direction:column;gap:8px;}',
      '.fki-bar-card textarea{resize:none;width:100%;box-sizing:border-box;border:none;outline:none;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:16px;line-height:24px;padding:4px 8px;}',
      '.fki-bar-card textarea::placeholder{color:var(--dsw-alias-label-caption);}',
      '.fki-bar-card textarea:disabled{opacity:.6;cursor:not-allowed;}',
      '.fki-bar-actions{display:flex;justify-content:flex-end;align-items:center;gap:8px;}',
      '.fki-bar-hint{flex:1;font-size:12px;color:var(--dsw-alias-label-tertiary);}',
      '.fki-send{background:var(--dsw-alias-button-info-fill);color:#fff;cursor:pointer;border:none;border-radius:999px;width:34px;height:34px;place-items:center;display:grid;}',
      '.fki-send:hover:not(:disabled){background:var(--dsw-alias-button-info-hover);}',
      '.fki-send:disabled{opacity:.4;cursor:default;}',
      /* 入口按钮（加号旁） */
      '.fki-entry{width:28px;height:28px;color:var(--dsw-alias-label-primary);cursor:pointer;background:var(--dsw-specific-selector);border:none;border-radius:999px;flex:none;place-items:center;display:grid;}',
      '.fki-entry:hover{background:var(--dsw-alias-interactive-bg-hover-solid);color:var(--dsw-alias-state-business-primary);}',
      /* 无痕卡片窗（浮窗） */
      '.fki-window{position:fixed;left:0;top:0;width:min(480px,calc(100vw - 48px));height:min(560px,calc(100vh - 180px));background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);border-radius:16px;box-shadow:var(--dsw-shadow-lv3);display:flex;flex-direction:column;overflow:hidden;z-index:10000;font:var(--dsw-font-markdown-body);}',
      '.fki-window[data-phase=closing]{pointer-events:none;animation:fki-close 0.32s ease-in forwards;}',
      '@keyframes fki-close{0%{opacity:1;transform:scale(1) translateY(0)}100%{opacity:0;transform:scale(.94) translateY(12px)}}',
      '.fki-window-head{flex:none;display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid var(--dsw-alias-border-l1);cursor:move;touch-action:none;user-select:none;}',
      '.fki-window-title{font-weight:600;font-size:13px;color:var(--dsw-alias-label-primary);}',
      '.fki-window-sub{flex:1;min-width:0;font-size:11px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
      '.fki-close{flex:none;width:24px;height:24px;border:none;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:16px;line-height:1;display:grid;place-items:center;}',
      '.fki-close:hover{background:var(--dsw-alias-interactive-bg-hover-danger);color:var(--dsw-alias-state-error-primary);}',
      '.fki-window-body{flex:1;min-height:0;overflow-y:auto;padding:12px;display:flex;flex-direction:column;gap:10px;}',
      '.fki-empty{color:var(--dsw-alias-label-tertiary);font-size:13px;line-height:20px;text-align:center;margin:auto;padding:0 16px;}',
      '.fki-msg{display:flex;flex-direction:column;}',
      '.fki-msg-user{align-items:flex-end;}',
      '.fki-msg-agent{align-items:flex-start;}',
      '.fki-msg-bubble{max-width:85%;white-space:pre-wrap;word-break:break-word;font-size:13px;line-height:20px;padding:8px 12px;border-radius:12px;}',
      '.fki-msg-user .fki-msg-bubble{background:var(--dsw-alias-button-info-fill);color:#fff;border-bottom-right-radius:4px;}',
      '.fki-msg-agent .fki-msg-bubble{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);border-bottom-left-radius:4px;}',
      '.fki-msg-error .fki-msg-bubble{color:var(--dsw-alias-state-error-primary);}',
      '.fki-caret{display:inline-block;width:7px;height:15px;background:var(--dsw-alias-accent, #7c6cff);vertical-align:-2px;animation:fki-caret 0.8s steps(2) infinite;}',
      '@keyframes fki-caret{0%,100%{opacity:1}50%{opacity:0}}',
      /* 粉碎动画：碎片背景必须显式指定——background 不自动继承，
         原 background:inherit 继承到 transparent，动画在播但碎片透明看不见 */
      '.forkbenn-shred{position:absolute;top:0;left:0;right:0;bottom:0;pointer-events:none;}',
      '.forkbenn-shred span{position:absolute;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);border-radius:3px;animation:forkbenn-fly 0.7s ease-out forwards;}',
      '@keyframes forkbenn-fly{0%{transform:translate(0,0) rotate(0);opacity:1}100%{transform:translate(var(--fx),var(--fy)) rotate(var(--fr));opacity:0}}',
    ].join('')
    if (typeof document !== 'undefined' && document.querySelector('style[data-plugin-css=' + JSON.stringify(CSS_ID) + ']') === null) {
      var tag = document.createElement('style')
      tag.dataset.plugin = 'dsh-incognito'
      tag.dataset.pluginCss = CSS_ID
      tag.textContent = css
      document.head.appendChild(tag)
    }

    // ── 无痕会话 store（模块级单例 + 订阅）───────────────────────────
    // phase: idle → opening → active → closing → idle
    var store = { phase: 'idle', sessionId: null, messages: [], busy: false, error: null }
    var listeners = new Set()
    function setStore(patch) {
      Object.assign(store, patch)
      listeners.forEach(function (fn) { try { fn() } catch (e) { /* ignore */ } })
    }
    function useStore() {
      var force = React.useReducer(function (x) { return x + 1 }, 0)[1]
      React.useEffect(function () {
        listeners.add(force)
        return function () { listeners.delete(force) }
      }, [])
      return store
    }

    // ── RPC 直连 host（绕过主 agent / 主会话）────────────────────────
    var ctxRef = null
    function rpc(method, payload) {
      return ctxRef.connection.rpc.call('/api', RPC_PREFIX + method, payload).then(function (r) {
        if (!r.ok) throw new Error(r.error.message || ('fork-incognito ' + method + ' 失败'))
        return r.value
      })
    }

    // ── 对话操作 ─────────────────────────────────────────────────────
    var pollSeq = 0

    function openIncognito() {
      if (store.phase !== 'idle') return
      // 先注册 shadow 再置状态：确保首次渲染时输入条已被替换，不闪官方条
      activateShadow()
      setStore({ phase: 'opening', error: null })
      rpc('open', {}).then(function (r) {
        pollSeq = (r && r.baseSeq) || 0
        setStore({ phase: 'active', sessionId: r.sessionId, messages: [], busy: false })
      }).catch(function (e) {
        deactivateShadow()
        setStore({ phase: 'idle', error: (e && e.message) || String(e) })
      })
    }

    function appendAgentText(delta) {
      var messages = store.messages.slice()
      var last = messages[messages.length - 1]
      if (last && last.role === 'agent' && last.streaming) {
        messages[messages.length - 1] = { role: 'agent', text: last.text + delta, streaming: true }
      } else {
        messages.push({ role: 'agent', text: delta, streaming: true })
      }
      setStore({ messages: messages })
    }

    function setFinalAgentText(text) {
      var messages = store.messages.slice()
      var last = messages[messages.length - 1]
      if (last && last.role === 'agent') {
        messages[messages.length - 1] = { role: 'agent', text: text, streaming: false }
      } else {
        messages.push({ role: 'agent', text: text, streaming: false })
      }
      setStore({ messages: messages })
    }

    function sendIncognito(text) {
      if (store.phase !== 'active' || store.busy || !store.sessionId) return
      var sessionId = store.sessionId
      var fromSeq = pollSeq
      setStore({ busy: true, messages: store.messages.concat([{ role: 'user', text: text }]) })
      var timer = setInterval(function () {
        rpc('poll', { sessionId: sessionId, fromSeq: fromSeq }).then(function (r) {
          if (r && r.text && r.text.length > 0) {
            fromSeq = r.lastSeq
            pollSeq = r.lastSeq
            appendAgentText(r.text)
          }
        }).catch(function () { /* 轮询失败静默，等 send 兜底 */ })
      }, 200)
      rpc('send', { sessionId: sessionId, text: text }).then(function (r) {
        return rpc('poll', { sessionId: sessionId, fromSeq: fromSeq }).then(function (last) {
          if (last && last.text && last.text.length > 0) {
            fromSeq = last.lastSeq
            pollSeq = last.lastSeq
            appendAgentText(last.text)
          }
          // 兜底：以 send 的完整输出为准（poll 有漏则以它覆盖）
          if (r && r.output) setFinalAgentText(r.output)
        })
      }).catch(function (e) {
        setStore({
          busy: false,
          messages: store.messages.concat([{ role: 'agent', text: '（发送失败：' + ((e && e.message) || String(e)) + '）', error: true }]),
        })
      }).then(function () {
        clearInterval(timer)
        setStore({ busy: false })
      })
    }

    function closeIncognito() {
      if (store.phase !== 'active') return
      var sessionId = store.sessionId
      setStore({ phase: 'closing', busy: true })
      // 焚毁后台执行，UI 不等它——立刻播关闭动画（窗口淡出 + 碎片飞散）。
      // 原实现先等 rpc('close')（dispose + 删目录可能数百 ms）再播动画，
      // 表现为点了没反应 + 卡顿；动画总时长 700ms 后收尾移除。
      rpc('close', { sessionId: sessionId }).catch(function () { /* 焚毁失败不阻塞 UI 关闭 */ })
      setTimeout(function () {
        deactivateShadow()
        setStore({ phase: 'idle', sessionId: null, messages: [], busy: false })
      }, 700)
    }

    // ── composer.bar shadow：无痕激活时替换官方输入条 ────────────────
    // 注意：ctx.slots.inject 返回 cordis Fiber（PromiseLike），不是普通函数——
    // 注销走 fiber.dispose()，且它是异步的（fire-and-forget）。
    var shadowDispose = null
    function activateShadow() {
      if (shadowDispose !== null || ctxRef === null) return
      shadowDispose = ctxRef.slots.inject('conversation.composer.bar', function () {
        return ctxRef.slots.register({
          name: 'conversation.composer.bar',
          priority: -1,
        }, IncognitoComposerBar)
      })
    }
    function deactivateShadow() {
      var fiber = shadowDispose
      if (fiber === null) return
      shadowDispose = null
      try {
        if (typeof fiber.dispose === 'function') {
          var p = fiber.dispose()
          if (p && typeof p.catch === 'function') p.catch(function () { /* ignore */ })
        } else if (typeof fiber === 'function') {
          fiber()
        }
      } catch (e) { /* ignore */ }
    }

    // ── 卡片窗（浮窗，可拖动）────────────────────────────────────────
    // 位置由 JS 维护（left/top），初始右下角（原 right:24/bottom:120 的等效坐标）；
    // 标题栏为拖动手柄，拖动受视口边界约束，至少留 48px 可见。
    function ForkWindow(props) {
      var s = props.s
      var shredding = s.phase === 'closing'
      var listRef = React.useRef(null)
      var winRef = React.useRef(null)
      var dragRef = React.useRef(null)
      var posState = React.useState(function () {
        var w = Math.min(480, window.innerWidth - 48)
        var h = Math.min(560, window.innerHeight - 180)
        // 初始位置避开右侧栏（Explorer pane 默认约 20% 视口宽）：
        // 窗口左缘 = 视口宽 - 窗口宽 - 24 - 右侧栏宽，保证默认不遮挡文件树
        var sidebarW = Math.round(window.innerWidth * 0.2)
        return {
          x: Math.max(0, window.innerWidth - w - 24 - sidebarW),
          y: Math.max(0, window.innerHeight - h - 120),
        }
      })
      var pos = posState[0]
      var setPos = posState[1]
      React.useEffect(function () {
        var el = listRef.current
        if (el) el.scrollTop = el.scrollHeight
      })
      var onHeadMouseDown = function (e) {
        if (s.phase !== 'active') return
        if (e.button !== 0) return
        // 关闭按钮不启动拖动；且这里不能 preventDefault——
        // mousedown 的 preventDefault 会取消随后的 click，关闭按钮会点不动
        if (e.target && e.target.closest && e.target.closest('.fki-close')) return
        var win = winRef.current
        if (!win) return
        var rect = win.getBoundingClientRect()
        dragRef.current = {
          startX: e.clientX, startY: e.clientY,
          baseX: rect.left, baseY: rect.top,
          w: rect.width, h: rect.height,
        }
        document.body.style.userSelect = 'none'
        document.body.style.cursor = 'move'
        var onMove = function (ev) {
          var d = dragRef.current
          if (!d) return
          var nx = d.baseX + ev.clientX - d.startX
          var ny = d.baseY + ev.clientY - d.startY
          // 边界：窗口至少留 48px 在视口内
          setPos({
            x: Math.min(Math.max(nx, 48 - d.w), window.innerWidth - 48),
            y: Math.min(Math.max(ny, 0), window.innerHeight - 48),
          })
        }
        var onUp = function (ev) {
          var d = dragRef.current
          dragRef.current = null
          document.removeEventListener('mousemove', onMove)
          document.removeEventListener('mouseup', onUp)
          document.body.style.userSelect = ''
          document.body.style.cursor = ''
          // 移动超过 3px 视为拖拽而非点击：抑制随后的 click（防止拖完误触关闭按钮）
          if (d && (Math.abs(ev.clientX - d.startX) > 3 || Math.abs(ev.clientY - d.startY) > 3)) {
            var suppress = function (ce) {
              ce.preventDefault()
              ce.stopPropagation()
              document.removeEventListener('click', suppress, true)
            }
            document.addEventListener('click', suppress, true)
          }
        }
        document.addEventListener('mousemove', onMove)
        document.addEventListener('mouseup', onUp)
      }
      var pieces = []
      if (shredding) {
        for (var i = 0; i < 8; i++) {
          pieces.push(jsx('span', {
            key: i,
            style: {
              width: (30 + (i * 13) % 40) + 'px',
              height: (8 + (i * 7) % 14) + 'px',
              left: ((i * 12) % 80) + '%',
              top: ((i * 17) % 70) + '%',
              '--fx': ((Math.random() * 200 - 100)).toFixed(0) + 'px',
              '--fy': ((Math.random() * 180 - 90)).toFixed(0) + 'px',
              '--fr': ((Math.random() * 360 - 180)).toFixed(0) + 'deg',
            }
          }))
        }
      }
      return ReactDOM.createPortal(jsx('div', {
        className: 'fki-window',
        'data-phase': s.phase,
        ref: winRef,
        style: { left: pos.x + 'px', top: pos.y + 'px' },
      },
        jsx('div', { className: 'fki-window-head', onMouseDown: onHeadMouseDown, title: '拖动可移动窗口' },
          jsx('span', { className: 'fki-window-title' }, '无痕会话'),
          jsx('span', { className: 'fki-window-sub' },
            s.phase === 'closing' ? '正在焚毁…' : (s.sessionId ? 'session ' + s.sessionId.slice(0, 8) + (s.busy ? ' · 回复中…' : '') : (s.phase === 'opening' ? '正在开启…' : ''))),
          jsx('button', {
            className: 'fki-close',
            onClick: closeIncognito,
            title: '关闭并焚毁（不留任何痕迹）',
            disabled: s.phase === 'opening' || s.phase === 'closing',
            children: '×'
          })
        ),
        jsx('div', { className: 'fki-window-body', ref: listRef },
          s.messages.length === 0
            ? jsx('div', { className: 'fki-empty' }, '无痕会话已开启。在下方输入框输入，内容只在这里显示，关闭后彻底焚毁。')
            : s.messages.map(function (m, i) {
                return jsx('div', {
                  className: 'fki-msg fki-msg-' + m.role + (m.error ? ' fki-msg-error' : ''),
                  key: i
                },
                  jsx('div', { className: 'fki-msg-bubble' }, m.text),
                  m.streaming ? jsx('span', { className: 'fki-caret' }) : null)
              })
        ),
        shredding ? jsx('div', { className: 'forkbenn-shred' }, pieces) : null
      ), document.body)
    }

    // ── 无痕输入条（composer.bar shadow 组件）────────────────────────
    function IncognitoComposerBar(props) {
      var s = useStore()
      var draftState = React.useState('')
      var draft = draftState[0]
      var setDraft = draftState[1]
      var textareaRef = React.useRef(null)
      var composingRef = React.useRef(false)

      React.useEffect(function () {
        if (s.phase === 'active' && textareaRef.current) {
          textareaRef.current.focus({ preventScroll: true })
        }
      }, [s.phase])

      if (s.phase === 'idle') return null

      var onKeyDown = function (e) {
        if (e.key === 'Enter' && e.shiftKey) return
        var composing = composingRef.current || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229
        if (e.key === 'Enter' && !composing) {
          e.preventDefault()
          if (s.busy || draft.trim() === '') return
          var text = draft
          setDraft('')
          sendIncognito(text)
        }
      }

      var send = function () {
        if (s.busy || draft.trim() === '') return
        var text = draft
        setDraft('')
        sendIncognito(text)
      }

      return jsx('div', { className: 'fki-bar', 'data-phase': s.phase },
        jsx('span', { className: 'fki-bar-badge' }, '无痕模式 · 输入只进入卡片窗'),
        jsx('div', { className: 'fki-bar-card' },
          jsx('textarea', {
            ref: textareaRef,
            value: draft,
            disabled: s.busy,
            placeholder: s.busy ? '子 agent 回复中…' : '输入消息，Enter 发送（关闭即焚毁）',
            rows: 2,
            onChange: function (e) { setDraft(e.target.value) },
            onKeyDown: onKeyDown,
            onCompositionStart: function () { composingRef.current = true },
            onCompositionEnd: function () {
              setTimeout(function () { composingRef.current = false }, 10)
            }
          }),
          jsx('div', { className: 'fki-bar-actions' },
            jsx('span', { className: 'fki-bar-hint' }, 'Shift+Enter 换行'),
            jsx('button', {
              className: 'fki-send',
              onClick: send,
              disabled: s.busy || draft.trim() === '',
              title: '发送到无痕会话',
              children: jsx('svg', { viewBox: '0 0 16 16', width: '14', height: '14', 'aria-hidden': true },
                jsx('path', {
                  d: 'M8.3125 0.980183C8.66767 1.0531 8.97902 1.20418 9.2627 1.43233C9.48724 1.61297 9.73029 1.85793 9.97949 2.10714L14.707 6.83468L13.293 8.24874L9 3.95577V15.0417H7V3.95577L2.70703 8.24874L1.29297 6.83468L6.02051 2.10714C6.26971 1.85793 6.51277 1.61297 6.7373 1.43233C6.97662 1.23986 7.28445 1.04402 7.6875 0.980183C7.8973 0.947006 8.1031 0.95516 8.3125 0.980183Z',
                  fill: 'currentColor'
                }))
            })
          )
        ),
        jsx(ForkWindow, { s: s })
      )
    }

    // ── 入口按钮（conversation.input.left：加号按钮旁边）──────────────
    // 注：命令菜单（commandUi/typert remote）在本部署未工作（commands 404），
    // 入口改为加号旁独立图标按钮，点击直连 fork-incognito RPC。
    function IncognitoEntryButton(props) {
      var s = useStore()
      if (s.phase !== 'idle') return null
      return jsx('button', {
        type: 'button',
        className: 'fki-entry',
        'aria-label': '无痕会话',
        title: '无痕会话：临时子 agent，关闭即焚毁',
        onClick: openIncognito,
        children: jsx('svg', {
          viewBox: '0 0 16 16', width: '14', height: '14', 'aria-hidden': true, fill: 'none',
          stroke: 'currentColor', strokeWidth: '1.6', strokeLinecap: 'round', strokeLinejoin: 'round'
        },
          jsx('path', { d: 'M2 5h12' }),
          jsx('path', { d: 'M2 8h12' }),
          jsx('path', { d: 'M2 11h8' })
        )
      })
    }

    // ── 插件主体 ─────────────────────────────────────────────────────
    function apply(ctx) {
      ctxRef = ctx

      // 入口：加号按钮旁边的「无痕会话」图标按钮
      var disposeEntry = null
      if (ctx.slots !== undefined) {
        disposeEntry = ctx.slots.inject('conversation.input.left', function () {
          return ctx.slots.register({
            name: 'conversation.input.left',
            id: 'fork-incognito',
            order: 0,
          }, IncognitoEntryButton)
        })
      }

      ctx.effect(function () {
        return function () {
          try { if (disposeEntry !== null) disposeEntry() } catch (e) { /* ignore */ }
          deactivateShadow()
          ctxRef = null
        }
      })
    }

    exports.inject = inject
    exports.apply = apply
    return module.exports
  }
})
