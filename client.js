/* dsh-pause-report — browser half.
 *
 * Adds two controls while a long task is running:
 *   - pause after the current step, then ask for a progress report
 *   - interrupt immediately, then ask for a progress report
 * After the report, the same Session can continue with optional new instructions.
 */
;(function () {
  const loader = typeof window !== 'undefined' ? window.__ModuleLoader__ : undefined
  if (!loader || typeof loader.load !== 'function') return

  loader.load({
    id: 'dsh-pause-report',
    factory(require) {
      const React = require('react')
      const h = React.createElement
      const { useEffect, useRef, useState } = React

      const NS = 'dsh-pause-report'

      const ZH = {
        pauseSoft: '本步后暂停并汇报',
        pauseSoftTitle: '等当前步骤或工具返回后，要求模型汇报当前成果并暂停',
        pauseHard: '立即暂停并汇报',
        pauseHardTitle: '立即中断当前步骤或工具；已排队的用户消息仍会先处理，随后要求模型汇报当前成果并暂停',
        pauseAndReport: '暂停并汇报',
        pauseAndReportTitle: '暂停当前目标并请求当前成果汇报',
        waitingBoundary: '已请求在当前步骤结束后暂停，等待步骤完成…',
        pausing: '正在暂停当前任务并准备汇报…',
        reporting: '已暂停，正在生成当前成果汇报…',
        paused: '已暂停。可以注入新指令后继续。',
        manualPaused: '目标已暂停。可以注入新指令后继续。',
        continued: '任务正在继续…',
        error: '操作失败：{message}',
        instructionLabel: '新指令',
        instructionPlaceholder: '输入新指令（可选），保留此前成果继续任务',
        continueWith: '注入指令并继续',
        continueGoal: '恢复目标并继续',
        continuePlain: '继续任务',
        continueTitle: '继续刚才暂停的任务',
      }

      const EN = {
        pauseSoft: 'Pause after step & report',
        pauseSoftTitle: 'Let the current step or tool finish, then request a progress report and pause',
        pauseHard: 'Pause now & report',
        pauseHardTitle: 'Interrupt the current step or tool immediately; already queued user messages still run first, then the model reports and pauses',
        pauseAndReport: 'Pause and report',
        pauseAndReportTitle: 'Pause the current goal and request a progress report',
        waitingBoundary: 'Pause requested after the current step; waiting for it to finish…',
        pausing: 'Pausing the current task and preparing a report…',
        reporting: 'Paused; generating the progress report…',
        paused: 'Paused. Add new instructions and continue.',
        manualPaused: 'Goal paused. Add new instructions and continue.',
        continued: 'Continuing the task…',
        error: 'Action failed: {message}',
        instructionLabel: 'New instruction',
        instructionPlaceholder: 'Optional new instruction; continue while keeping prior work',
        continueWith: 'Add instruction and continue',
        continueGoal: 'Resume goal and continue',
        continuePlain: 'Continue task',
        continueTitle: 'Continue the paused task',
      }

      const BUSY_PHASES = new Set(['waiting-boundary', 'pausing', 'reporting', 'continuing'])

      let translate

      function tt(key, values) {
        let text
        try {
          text = translate ? translate(key) : undefined
        } catch {
          text = undefined
        }
        if (text === undefined || text === null || text === '' || text === key) {
          const prefersZh = typeof document === 'undefined'
            || /^zh\b/i.test(document.documentElement.lang || '')
          text = prefersZh ? ZH[key] : EN[key]
        }
        if (text === undefined || text === null) text = ZH[key] ?? EN[key] ?? key
        let out = String(text)
        const names = values ? Object.keys(values) : []
        for (let index = 0; index < names.length; index += 1) {
          out = out.split(`{${names[index]}}`).join(String(values[names[index]]))
        }
        return out
      }

      async function requestJson(path, init) {
        const response = await fetch(path, init)
        let data
        try {
          data = await response.json()
        } catch {
          data = undefined
        }
        if (!response.ok) {
          const error = new Error(data?.message || data?.error || `HTTP ${response.status}`)
          error.code = data?.error
          error.status = response.status
          throw error
        }
        return data
      }

      function statePath(sessionId) {
        return `api/pause-report/state?sessionId=${encodeURIComponent(sessionId)}`
      }

      function actionPath(action) {
        return `api/pause-report/${action}`
      }

      function postAction(action, body) {
        return requestJson(actionPath(action), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
      }

      const CSS = `
.dsh-pause-report {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
  color: var(--dsw-alias-label-secondary, #5f6b7a);
  font-size: 12px;
  line-height: 20px;
}
.dsh-pause-report__row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.dsh-pause-report__status {
  min-width: 0;
  overflow-wrap: anywhere;
}
.dsh-pause-report__status[data-tone="error"] {
  color: var(--dsw-alias-state-error-primary, #b42318);
}
.dsh-pause-report__button {
  appearance: none;
  border: 1px solid var(--dsw-alias-border-l2, #d0d7de);
  border-radius: 7px;
  background: var(--dsw-alias-bg-layer-1, transparent);
  color: var(--dsw-alias-label-primary, #1f2937);
  cursor: pointer;
  font: inherit;
  line-height: 22px;
  padding: 1px 8px;
  white-space: nowrap;
}
.dsh-pause-report__button:hover:not(:disabled) {
  border-color: var(--dsw-alias-brand-primary, #1d5d9a);
}
.dsh-pause-report__button:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, #1d5d9a);
  outline-offset: 1px;
}
.dsh-pause-report__button:disabled {
  cursor: default;
  opacity: 0.55;
}
.dsh-pause-report__button--danger {
  color: var(--dsw-alias-state-warn-primary, #9a5b00);
}
.dsh-pause-report__form {
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: min(520px, 100%);
}
.dsh-pause-report__input {
  box-sizing: border-box;
  width: 100%;
  min-height: 42px;
  max-height: 140px;
  resize: vertical;
  border: 1px solid var(--dsw-alias-border-l2, #d0d7de);
  border-radius: 8px;
  background: var(--dsw-alias-bg-base, transparent);
  color: var(--dsw-alias-label-primary, #1f2937);
  font: inherit;
  line-height: 18px;
  padding: 6px 8px;
}
.dsh-pause-report__input::placeholder {
  color: var(--dsw-alias-label-secondary, #5f6b7a);
}
.dsh-pause-report__input:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, #1d5d9a);
  outline-offset: 1px;
}
`

      function injectStyles() {
        if (typeof document === 'undefined') return () => {}
        const previous = document.querySelector('style[data-plugin="dsh-pause-report"]')
        if (previous !== null) previous.remove()
        const style = document.createElement('style')
        style.dataset.plugin = 'dsh-pause-report'
        style.textContent = CSS
        document.head.appendChild(style)
        return () => {
          try {
            style.remove()
          } catch {
            /* already detached */
          }
        }
      }

      function PauseReportControls(props) {
        const sessionId = props.sessionId
        const sessionRunning = props.useSession((session) => session?.running) ?? false
        const [snapshot, setSnapshot] = useState(null)
        const [refresh, setRefresh] = useState(0)
        const [instruction, setInstruction] = useState('')
        const [action, setAction] = useState(null)
        const [actionError, setActionError] = useState('')
        const requestSeq = useRef(0)

        useEffect(() => {
          if (!sessionId) {
            setSnapshot(null)
            return undefined
          }
          let cancelled = false
          let timer
          const tick = async () => {
            let data
            const seq = ++requestSeq.current
            try {
              data = await requestJson(statePath(sessionId))
              if (!cancelled && seq === requestSeq.current) setSnapshot(data)
            } catch {
              /* keep the previous state across transient local fetch failures */
            }
            if (cancelled) return
            const busy = data?.pause && BUSY_PHASES.has(data.pause.phase)
            const active = sessionRunning
              || busy === true
              || data?.goal?.phase === 'active'
              || data?.goal?.phase === 'paused'
              || data?.pause?.phase === 'paused'
            timer = setTimeout(tick, active ? 800 : 2500)
          }
          void tick()
          return () => {
            cancelled = true
            clearTimeout(timer)
          }
        }, [sessionId, sessionRunning, refresh])

        if (!sessionId) return null
        if (snapshot === null) return null
        if (snapshot.supported === false) return null

        const pause = snapshot?.pause
        const goal = snapshot?.goal
        const busyPhase = pause !== null && pause !== undefined && BUSY_PHASES.has(pause.phase)
        const running = snapshot.running === true
        const canPause = snapshot.canPause === true
        const canContinue = snapshot?.canContinue === true
        const paused = pause?.phase === 'paused'
        const manualPaused = goal?.phase === 'paused'
        const visible = running || busyPhase || canPause || canContinue || paused || manualPaused
          || pause?.phase === 'error'
        if (!visible) return null

        const pauseState = action !== null
        const runPause = async (mode) => {
          setAction(`pause-${mode}`)
          setActionError('')
          try {
            const data = await postAction('pause', { sessionId, mode })
            requestSeq.current += 1
            setSnapshot(data)
            setRefresh((value) => value + 1)
          } catch (error) {
            setActionError(error instanceof Error ? error.message : String(error))
          } finally {
            setAction(null)
          }
        }
        const runContinue = async () => {
          setAction('continue')
          setActionError('')
          try {
            const data = await postAction('continue', { sessionId, instruction })
            requestSeq.current += 1
            setSnapshot(data)
            setInstruction('')
            setRefresh((value) => value + 1)
          } catch (error) {
            setActionError(error instanceof Error ? error.message : String(error))
          } finally {
            setAction(null)
          }
        }

        let status
        let statusTone = 'normal'
        if (pause?.phase === 'waiting-boundary') status = tt('waitingBoundary')
        else if (pause?.phase === 'pausing') status = tt('pausing')
        else if (pause?.phase === 'reporting') status = tt('reporting')
        else if (pause?.phase === 'continuing') status = tt('continued')
        else if (pause?.phase === 'paused' && !running) status = tt('paused')
        else if (pause?.phase === 'error') {
          status = tt('error', { message: pause.error || pause.errorCode || '' })
          statusTone = 'error'
        } else if (manualPaused && !running) status = tt('manualPaused')

        const visibleError = actionError || (statusTone === 'error' ? '' : null)
        const plainContinueLabel = instruction.trim() !== ''
          ? tt('continueWith')
          : (manualPaused || (goal?.phase === 'paused') ? tt('continueGoal') : tt('continuePlain'))

        const rows = []
        if (status) {
          rows.push(h('div', {
            key: 'status',
            className: 'dsh-pause-report__status',
            'data-tone': statusTone,
            role: statusTone === 'error' ? 'alert' : 'status',
            'aria-live': 'polite',
          }, status))
        }
        if (visibleError) {
          rows.push(h('div', {
            key: 'action-error',
            className: 'dsh-pause-report__status',
            'data-tone': 'error',
            role: 'alert',
          }, tt('error', { message: visibleError })))
        }
        if (!busyPhase && canPause) {
          const buttons = []
          if (running) {
            buttons.push(h('button', {
              key: 'soft',
              type: 'button',
              className: 'dsh-pause-report__button',
              title: tt('pauseSoftTitle'),
              'aria-label': tt('pauseSoft'),
              disabled: pauseState,
              onClick: () => { void runPause('soft') },
            }, tt('pauseSoft')))
          }
          buttons.push(h('button', {
            key: 'hard',
            type: 'button',
            className: 'dsh-pause-report__button dsh-pause-report__button--danger',
            title: running ? tt('pauseHardTitle') : tt('pauseAndReportTitle'),
            'aria-label': running ? tt('pauseHard') : tt('pauseAndReport'),
            disabled: pauseState,
            onClick: () => { void runPause('hard') },
          }, running ? tt('pauseHard') : tt('pauseAndReport')))
          rows.push(h('div', { key: 'pause-row', className: 'dsh-pause-report__row' }, buttons))
        }
        if (!busyPhase && canContinue) {
          rows.push(h('div', { key: 'continue-form', className: 'dsh-pause-report__form' }, [
            h('textarea', {
              key: 'instruction',
              className: 'dsh-pause-report__input',
              'aria-label': tt('instructionLabel'),
              placeholder: tt('instructionPlaceholder'),
              value: instruction,
              rows: 2,
              disabled: pauseState,
              onChange: (event) => { setInstruction(event.target.value) },
              onKeyDown: (event) => {
                if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && action === null) {
                  event.preventDefault()
                  void runContinue()
                }
              },
            }),
            h('div', { key: 'continue-row', className: 'dsh-pause-report__row' }, [
              h('button', {
                key: 'continue',
                type: 'button',
                className: 'dsh-pause-report__button',
                title: tt('continueTitle'),
                disabled: pauseState,
                onClick: () => { void runContinue() },
              }, plainContinueLabel),
            ]),
          ]))
        }
        if (rows.length === 0) return null
        return h('div', {
          className: 'dsh-pause-report',
          role: 'group',
          'aria-label': tt('pauseAndReport'),
        }, rows)
      }

      function apply(ctx) {
        const slots = ctx?.slots
        if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') return

        ctx.effect(() => {
          let off
          try {
            if (ctx.locale && typeof ctx.locale.register === 'function') {
              off = ctx.locale.register(NS, { zh: ZH, en: EN })
            }
            if (ctx.locale && typeof ctx.locale.bind === 'function') {
              const bound = ctx.locale.bind(NS)
              if (typeof bound === 'function') translate = bound
            }
          } catch {
            translate = undefined
          }
          return () => {
            translate = undefined
            try {
              if (typeof off === 'function') off()
            } catch {
              /* ignore late locale cleanup */
            }
          }
        }, 'pause-report: locale')

        ctx.effect(() => injectStyles(), 'pause-report: styles')
        ctx.effect(
          () => slots.inject('conversation.composer.dock', () => slots.register({
            name: 'conversation.composer.dock',
            id: 'pause-report-controls',
            order: 6,
          }, PauseReportControls)),
          'pause-report: controls',
        )
      }

      return {
        inject: ['slots', 'locale'],
        apply,
      }
    },
  })
})()
