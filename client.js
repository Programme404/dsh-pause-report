/* dsh-pause-report — browser half.
 *
 * Adds one compact pause/continue control to the native composer toolbar:
 *   - while a long task runs, request a pause after the current step
 *   - after pausing, continue the task with the composer draft as optional instructions
 * The control sits immediately before the native send/stop button and uses the
 * same compact ghost-button proportions as the microphone control.
 * If that native composer structure cannot be targeted, the control falls back
 * to rendering through the official conversation.input.right slot. The plugin
 * configuration can also force that official slot implementation.
 */
;(function () {
  const loader = typeof window !== 'undefined' ? window.__ModuleLoader__ : undefined
  if (!loader || typeof loader.load !== 'function') return

  loader.load({
    id: 'dsh-pause-report',
    factory(require) {
      const React = require('react')
      const { useEffect, useRef, useState } = React
      const h = React.createElement

      const NS = 'dsh-pause-report'

      const ZH = {
        pauseSoft: '本步后暂停',
        pauseSoftTitle: '等当前步骤或工具返回后暂停任务，并生成当前成果汇报',
        pauseAndReport: '暂停并汇报',
        pauseAndReportTitle: '暂停当前任务并请求当前成果汇报',
        waitingBoundary: '已请求在当前步骤结束后暂停，等待步骤完成…',
        pausing: '正在暂停当前任务并准备汇报…',
        reporting: '已暂停，正在生成当前成果汇报…',
        continued: '任务正在继续…',
        error: '操作失败：{message}',
        continueWith: '注入指令并继续',
        continueGoal: '恢复目标并继续',
        continuePlain: '继续任务',
        continueTitle: '将输入框中的内容作为新指令（可选）并继续刚才暂停的任务',
      }

      const EN = {
        pauseSoft: 'Pause after step',
        pauseSoftTitle: 'Let the current step or tool finish, then pause and report the current progress',
        pauseAndReport: 'Pause and report',
        pauseAndReportTitle: 'Pause the current goal and request a progress report',
        waitingBoundary: 'Pause requested after the current step; waiting for it to finish…',
        pausing: 'Pausing the current task and preparing a report…',
        reporting: 'Paused; generating the progress report…',
        continued: 'Continuing the task…',
        error: 'Action failed: {message}',
        continueWith: 'Add instruction and continue',
        continueGoal: 'Resume goal and continue',
        continuePlain: 'Continue task',
        continueTitle: 'Use the composer draft as an optional new instruction and continue the paused task',
      }

      const BUSY_PHASES = new Set(['waiting-boundary', 'pausing', 'reporting', 'continuing'])
      const TOGGLE_ATTRIBUTE = 'data-pause-report-toggle'
      const FALLBACK_ATTRIBUTE = 'data-pause-report-fallback'
      const OFFICIAL_ATTRIBUTE = 'data-pause-report-official'
      const SVG_NS = 'http://www.w3.org/2000/svg'
      const INJECTION_FALLBACK_DELAY_MS = 800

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
.dsh-pause-report-toggle {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
  flex: none;
  font: inherit;
  line-height: 18px;
}
.dsh-pause-report-toggle[hidden] {
  display: none;
}
.dsh-pause-report-toggle:disabled {
  cursor: not-allowed;
  opacity: 0.4;
}
.dsh-pause-report-toggle:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, #1d5d9a);
  outline-offset: 1px;
}
.dsh-pause-report-toggle:active:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-active);
}
.dsh-pause-report-toggle[data-tone="error"] {
  color: var(--dsw-alias-state-error-primary, #b42318);
}
.dsh-pause-report-toggle > svg {
  display: block;
  flex: none;
}
@media (hover: hover) {
  .dsh-pause-report-toggle:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
  }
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

      function iconParts(mode) {
        const parts = [
          ['circle', { cx: 8, cy: 8, r: 6.5, vectorEffect: 'non-scaling-stroke' }],
        ]
        if (mode === 'pause') {
          parts.push(
            ['path', { d: 'M6.5 5V11', vectorEffect: 'non-scaling-stroke' }],
            ['path', { d: 'M9.5 5V11', vectorEffect: 'non-scaling-stroke' }],
          )
        } else {
          parts.push(['path', {
            d: 'M10.3329 7.91346C10.3996 7.95195 10.3996 8.04818 10.3329 8.08667L6.78304 10.1362C6.71638 10.1747 6.63304 10.1266 6.63304 10.0496L6.63304 5.95055C6.63304 5.87357 6.71638 5.82546 6.78304 5.86395L10.3329 7.91346Z',
            vectorEffect: 'non-scaling-stroke',
          }])
        }
        return parts
      }

      function domAttributeName(name) {
        return name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)
      }

      /** Same 16-unit artwork box and regular 1px stroke as the native mic icon. */
      function createIcon(mode) {
        const svg = document.createElementNS(SVG_NS, 'svg')
        svg.setAttribute('width', '18')
        svg.setAttribute('height', '18')
        svg.setAttribute('viewBox', '0 0 16 16')
        svg.setAttribute('fill', 'none')
        svg.setAttribute('stroke', 'currentColor')
        svg.setAttribute('stroke-width', '1')
        svg.setAttribute('aria-hidden', 'true')
        for (const [tag, attributes] of iconParts(mode)) {
          const element = document.createElementNS(SVG_NS, tag)
          for (const [name, value] of Object.entries(attributes)) {
            element.setAttribute(domAttributeName(name), value)
          }
          svg.appendChild(element)
        }
        return svg
      }

      function createIconElement(mode) {
        return h('svg', {
          width: 18,
          height: 18,
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1,
          'aria-hidden': true,
        }, ...iconParts(mode).map(([tag, attributes], index) => h(tag, { key: index, ...attributes })))
      }

      function findComposerCard(sessionId) {
        for (const card of document.querySelectorAll('[data-composer-card]')) {
          if (card.getAttribute('data-composer-session') === sessionId) return card
        }
        return null
      }

      function PauseToggleController(props) {
        const sessionId = props.sessionId
        const sessionRunning = props.useSession((session) => session?.running) ?? false
        const inputDraft = props.useInput((state) => state?.draft ?? '')
        const inputActions = props.inputActions
        const [snapshot, setSnapshot] = useState(null)
        const [refresh, setRefresh] = useState(0)
        const [action, setAction] = useState(null)
        const [actionError, setActionError] = useState('')
        const [slotFallback, setSlotFallback] = useState(false)
        const requestSeq = useRef(0)
        const buttonRef = useRef(null)
        const clickRef = useRef(null)
        const actionInFlight = useRef(false)
        const draftRef = useRef(inputDraft)
        draftRef.current = inputDraft
        const snapshotReady = snapshot !== null
        const useOfficialButton = snapshot?.useOfficialButton === true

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

        useEffect(() => {
          if (!sessionId || !snapshotReady) return undefined
          if (useOfficialButton) return undefined
          // Once the automatic slot fallback is active, keep it for this mount.
          if (slotFallback) return undefined
          if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') {
            setSlotFallback(true)
            return undefined
          }
          const button = document.createElement('button')
          button.type = 'button'
          button.className = 'dsh-pause-report-toggle'
          button.setAttribute(TOGGLE_ATTRIBUTE, '')
          button.hidden = true
          button.addEventListener('mousedown', (event) => {
            if (event.cancelable) event.preventDefault()
          })
          button.addEventListener('click', () => {
            if (typeof clickRef.current === 'function') clickRef.current()
          })
          buttonRef.current = button

          // DSH's composer card ends with its toolbar row; the row's last
          // child is the trailing group holding the input slots, the voice
          // activity, and the native send/stop buttons. Keeping this button
          // as a direct child immediately before those buttons preserves the
          // native layout gap and leaves the voice input untouched. This is a
          // best-effort placement: if that composer shape changes, the official
          // slot fallback below takes over.
          const ensurePlaced = () => {
            const card = findComposerCard(sessionId)
            const row = card?.lastElementChild ?? null
            const trailing = row?.lastElementChild ?? null
            if (!trailing) {
              if (button.parentNode) button.remove()
              return false
            }
            const anchor = Array.from(trailing.children)
              .find((child) => child.tagName === 'BUTTON' && child !== button) ?? null
            if (!anchor) {
              if (button.parentNode) button.remove()
              return false
            }
            if (button.parentNode !== trailing || button.nextElementSibling !== anchor) {
              trailing.insertBefore(button, anchor)
            }
            return true
          }

          let pending
          let fallbackTimer
          let fallbackActive = false
          let disposed = false
          let observer

          const stopWatching = () => {
            if (observer) observer.disconnect()
            if (pending !== undefined) {
              clearTimeout(pending)
              pending = undefined
            }
            if (fallbackTimer !== undefined) {
              clearTimeout(fallbackTimer)
              fallbackTimer = undefined
            }
          }

          const enterFallback = () => {
            if (disposed || fallbackActive) return
            fallbackActive = true
            if (button.parentNode) button.remove()
            if (buttonRef.current === button) buttonRef.current = null
            stopWatching()
            setSlotFallback(true)
          }

          const updatePlacement = () => {
            if (fallbackActive) return
            let placed = false
            try {
              placed = ensurePlaced()
            } catch {
              if (button.parentNode) button.remove()
            }
            if (placed) {
              if (fallbackTimer !== undefined) {
                clearTimeout(fallbackTimer)
                fallbackTimer = undefined
              }
              return
            }
            if (fallbackTimer === undefined) {
              fallbackTimer = setTimeout(() => {
                fallbackTimer = undefined
                enterFallback()
              }, INJECTION_FALLBACK_DELAY_MS)
            }
          }

          const schedule = () => {
            if (pending !== undefined || fallbackActive) return
            pending = setTimeout(() => {
              pending = undefined
              updatePlacement()
            }, 80)
          }
          observer = new MutationObserver(schedule)
          if (document.body) observer.observe(document.body, { childList: true, subtree: true })
          updatePlacement()
          return () => {
            disposed = true
            stopWatching()
            if (button.parentNode) button.remove()
            if (buttonRef.current === button) buttonRef.current = null
          }
        }, [sessionId, snapshotReady, useOfficialButton, slotFallback])

        const pause = snapshot?.pause ?? null
        const goal = snapshot?.goal ?? null
        const busyPhase = pause !== null && BUSY_PHASES.has(pause.phase)
        const canPause = snapshot?.canPause === true
        const canContinue = snapshot?.canContinue === true
        const manualPaused = goal?.phase === 'paused'
        const pauseActive = pause !== null
          && (BUSY_PHASES.has(pause.phase) || pause.phase === 'paused' || pause.phase === 'error')
        const mode = pauseActive || manualPaused ? 'continue' : 'pause'
        const visible = snapshot !== null
          && snapshot.supported !== false
          && (canPause || canContinue || busyPhase || pauseActive || manualPaused)
        const slotButton = slotFallback || useOfficialButton
        const actionPending = action !== null
        const disabled = actionPending || (mode === 'pause' ? !canPause : !canContinue)
        const running = snapshot?.running === true
        const hasDraft = typeof inputDraft === 'string' && inputDraft.trim() !== ''

        let label
        let title
        if (busyPhase) {
          label = title = pause.phase === 'waiting-boundary'
            ? tt('waitingBoundary')
            : pause.phase === 'pausing'
              ? tt('pausing')
              : pause.phase === 'reporting'
                ? tt('reporting')
                : tt('continued')
        } else if (mode === 'pause') {
          label = running ? tt('pauseSoft') : tt('pauseAndReport')
          title = running ? tt('pauseSoftTitle') : tt('pauseAndReportTitle')
        } else {
          label = hasDraft
            ? tt('continueWith')
            : manualPaused ? tt('continueGoal') : tt('continuePlain')
          title = tt('continueTitle')
        }

        const errorText = actionError
          || (pause?.phase === 'error' ? (pause.error || pause.errorCode || '') : '')
        const tone = errorText !== '' ? 'error' : 'normal'
        if (errorText !== '') title = tt('error', { message: errorText })

        useEffect(() => {
          const button = buttonRef.current
          if (!button) return
          button.hidden = !visible
          button.disabled = !visible || disabled
          if (label) button.setAttribute('aria-label', label)
          else button.removeAttribute('aria-label')
          if (title) button.setAttribute('title', title)
          else button.removeAttribute('title')
          if (tone === 'error') button.setAttribute('data-tone', 'error')
          else button.removeAttribute('data-tone')
          if (button.getAttribute('data-mode') !== mode) {
            while (button.firstChild) button.removeChild(button.firstChild)
            button.appendChild(createIcon(mode))
            button.setAttribute('data-mode', mode)
          }
        }, [visible, disabled, label, title, tone, mode])

        const runPause = async () => {
          actionInFlight.current = true
          setAction('pause')
          setActionError('')
          try {
            const data = await postAction('pause', { sessionId })
            requestSeq.current += 1
            setSnapshot(data)
            setRefresh((value) => value + 1)
          } catch (error) {
            setActionError(error instanceof Error ? error.message : String(error))
          } finally {
            actionInFlight.current = false
            setAction(null)
          }
        }

        const runContinue = async () => {
          const submittedDraft = typeof draftRef.current === 'string' ? draftRef.current : ''
          actionInFlight.current = true
          setAction('continue')
          setActionError('')
          try {
            const data = await postAction('continue', { sessionId, instruction: submittedDraft })
            requestSeq.current += 1
            setSnapshot(data)
            if (submittedDraft.trim() !== ''
              && draftRef.current === submittedDraft
              && inputActions && typeof inputActions.setDraft === 'function') {
              inputActions.setDraft('')
            }
            setRefresh((value) => value + 1)
          } catch (error) {
            setActionError(error instanceof Error ? error.message : String(error))
          } finally {
            actionInFlight.current = false
            setAction(null)
          }
        }

        clickRef.current = () => {
          if (!visible || disabled || actionInFlight.current) return
          if (mode === 'continue') void runContinue()
          else void runPause()
        }

        if (!slotButton || !sessionId || !visible) return null

        return h('button', {
          type: 'button',
          className: 'dsh-pause-report-toggle',
          [TOGGLE_ATTRIBUTE]: '',
          [FALLBACK_ATTRIBUTE]: slotFallback ? '' : undefined,
          [OFFICIAL_ATTRIBUTE]: useOfficialButton ? '' : undefined,
          disabled,
          'aria-label': label,
          title,
          'data-tone': tone === 'error' ? 'error' : undefined,
          'data-mode': mode,
          onMouseDown: (event) => {
            if (event.cancelable) event.preventDefault()
          },
          onClick: () => {
            if (typeof clickRef.current === 'function') clickRef.current()
          },
        }, createIconElement(mode))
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
        // Registering in the input row ties the lifecycle and session props to
        // the composer. The controller prefers injecting the toggle next to the
        // native submit button and renders this slot cell only when that DOM
        // shape cannot be found or when the plugin configuration selects the
        // official implementation.
        ctx.effect(
          () => slots.inject('conversation.input.right', () => slots.register({
            name: 'conversation.input.right',
            id: 'pause-report-toggle',
          }, PauseToggleController)),
          'pause-report: toggle',
        )
      }

      return {
        inject: ['slots', 'locale'],
        apply,
      }
    },
  })
})()
