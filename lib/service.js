import { randomUUID } from 'node:crypto'

export const REPORT_PROMPT = [
  '【暂停任务 · 当前成果汇报】',
  '用户已暂停当前长程任务。请只基于到目前为止的会话、已完成的改动、工具结果和尚未完成的步骤，向用户做一次清楚的进展汇报。',
  '请覆盖：1. 已完成的成果以及已修改或产出的文件；2. 尚未完成、尚未验证或存在风险的部分；3. 当前暂停位置和建议的下一步。',
  '不要调用任何工具，不要继续执行、修改文件或运行命令。只输出汇报，然后结束本轮，等待用户补充新指令或继续。',
].join('\n')

export const CONTINUE_PROMPT = [
  '请继续刚才暂停的任务。先确认当前已完成的成果、工作区状态和未完成步骤，再从暂停处继续；',
  '保留之前的会话和工具结果，不要重复已完成的工作。',
].join('\n')

/**
 * The pause plugin wraps a direct human instruction this way so the model
 * knows it continues the paused task. The exact prefix is a compatibility
 * contract with other plugins that need to recover the user's instruction
 * (for example the time estimator's combined prompt).
 */
export const CONTINUED_INSTRUCTION_PREFIX = [
  '用户已输入新的指令，继续刚才暂停的任务。请保留之前的成果和上下文，并执行下面的新指令：',
  '',
  '',
].join('\n')

const BUSY_PHASES = new Set(['waiting-boundary', 'pausing', 'reporting', 'continuing'])

export class PauseReportError extends Error {
  constructor(code, message, status = 409) {
    super(message)
    this.name = 'PauseReportError'
    this.code = code
    this.status = status
  }
}

function errorMessage(error) {
  if (error && typeof error === 'object') {
    return String(error.message ?? error.code ?? error)
  }
  return String(error)
}

function isBusy(state) {
  return state !== undefined && BUSY_PHASES.has(state.phase)
}

function isSubagent(agent) {
  return agent?.session?.header?.origin === 'subagent'
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const key of Object.keys(value)) deepFreeze(value[key])
  return value
}

/**
 * Synthetic pause instructions are model-visible user messages but not direct
 * human prompts. Using our own source keeps other plugins (for example a
 * duration estimator waiting for direct human input) from treating them as a
 * new task, and withholds direct-human tool authority from the report turn.
 */
function createPluginMessage(text, summary) {
  return deepFreeze({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'pause-report',
      form: 'notice',
      summary,
    },
  })
}

function publicGoal(goal) {
  if (!goal) return null
  return {
    id: goal.id,
    revision: goal.revision,
    phase: goal.phase,
    activation: goal.activation,
    roundsStarted: goal.roundsStarted,
    maxGoalRounds: goal.maxGoalRounds,
  }
}

function publicPause(state) {
  if (!state) return null
  return {
    phase: state.phase,
    error: state.error ?? null,
    errorCode: state.errorCode ?? null,
    reportOutcome: state.reportOutcome ?? null,
    reportReady: state.phase === 'paused',
  }
}

function continuedInstruction(text) {
  return `${CONTINUED_INSTRUCTION_PREFIX}${text}`
}

/**
 * Recover the raw instruction from a continue prompt injected by this plugin.
 * @param text - candidate direct user message text.
 * @returns the trimmed instruction, or null when the text is not a pause continue prompt.
 */
export function parseContinuedInstruction(text) {
  if (typeof text !== 'string' || !text.startsWith(CONTINUED_INSTRUCTION_PREFIX)) return null
  const instruction = text.slice(CONTINUED_INSTRUCTION_PREFIX.length)
  return instruction === '' ? null : instruction
}

/**
 * Coordinates pause → report → continue on one Session without forking,
 * clearing, or replacing its history.
 *
 * Dependencies are injected as the Host services themselves so tests can
 * exercise the state machine without a live LLM.
 */
export function createPauseReportService(ctx, options = {}) {
  const states = new Map()
  const reportPrompt = options.reportPrompt ?? REPORT_PROMPT
  const continuePrompt = options.continuePrompt ?? CONTINUE_PROMPT
  const newRequestId = typeof options.newRequestId === 'function' ? options.newRequestId : randomUUID
  const promptTimeoutMs = Number.isFinite(options.promptTimeoutMs) && options.promptTimeoutMs > 0
    ? options.promptTimeoutMs
    : 15_000
  let disposed = false

  function requireAgent(sessionId) {
    const agent = ctx.agents.get(sessionId)
    if (!agent) {
      throw new PauseReportError('SESSION_NOT_LIVE', 'This session is not loaded as a live agent.', 404)
    }
    return agent
  }

  function requireRootAgent(sessionId) {
    const agent = requireAgent(sessionId)
    if (isSubagent(agent)) {
      throw new PauseReportError('SUBAGENT_UNSUPPORTED', 'Pause and report is available for ordinary sessions, not subagent sessions.', 409)
    }
    return agent
  }

  function readGoal(agent) {
    return ctx.goals.get(agent) ?? null
  }

  function fail(state, code, message) {
    if (!state) return
    state.phase = 'error'
    state.errorCode = code
    state.error = message
    state.updatedAt = Date.now()
  }

  function snapshot(sessionId) {
    const agent = ctx.agents.get(sessionId)
    const supported = agent !== undefined && !isSubagent(agent)
    const running = agent?.status === 'running'
    const state = states.get(sessionId)

    let goal = null
    if (supported) {
      try {
        goal = publicGoal(readGoal(agent))
      } catch {
        goal = null
      }
    }
    const busy = isBusy(state)
    const goalPaused = goal?.phase === 'paused'
    const canPause = supported
      && !busy
      && (running || (goal?.phase === 'active' && goal.activation === 'armed'))
    const recoverableError = state?.phase === 'error' && goal === null
    const canContinue = supported
      && !busy
      && !running
      && (state?.phase === 'paused' || goalPaused || recoverableError)

    return {
      sessionId,
      supported,
      live: agent !== undefined,
      running,
      goal,
      pause: publicPause(state),
      canPause,
      canContinue,
      busy,
    }
  }

  function pauseActiveGoal(agent, state) {
    let lastError
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const goal = readGoal(agent)
      if (!goal || goal.phase !== 'active') return goal
      try {
        const paused = ctx.goals.pause(agent, { id: goal.id, revision: goal.revision })
        state.goalPaused = true
        state.goalId = paused.id
        state.goalRevision = paused.revision
        return paused
      } catch (error) {
        lastError = error
      }
    }
    throw lastError
  }

  function promptUser(sessionId, text, mode, requestId = newRequestId()) {
    const signal = AbortSignal.timeout(promptTimeoutMs)
    return ctx.sessionController.prompt({
      requestId,
      sessionId,
      mode,
      content: [{ type: 'text', text }],
    }, signal).then((result) => ({ ...result, requestId }))
  }

  function enqueuePluginPrompt(agent, text, summary) {
    if (typeof agent.followup !== 'function') {
      throw new PauseReportError('PROMPT_UNAVAILABLE', 'The live agent cannot accept follow-up input.', 409)
    }
    const message = createPluginMessage(text, summary)
    agent.followup(message)
    return message
  }

  async function sendReport(sessionId, state) {
    state.phase = 'reporting'
    state.error = null
    state.errorCode = null
    state.reportSeen = false
    state.updatedAt = Date.now()
    const agent = ctx.agents.get(sessionId)
    if (!agent) {
      throw new PauseReportError('SESSION_NOT_LIVE', 'This session is no longer loaded.')
    }
    const message = enqueuePluginPrompt(agent, reportPrompt, 'Pause report request')
    state.reportMessageId = message.id
    state.reportRequestedAt = Date.now()
  }

  async function beginPause(sessionId, state) {
    if (disposed || states.get(sessionId) !== state) return
    if (state.phase !== 'waiting-boundary' && state.phase !== 'pausing') return
    state.phase = 'pausing'
    state.updatedAt = Date.now()
    const agent = ctx.agents.get(sessionId)
    if (!agent) {
      fail(state, 'SESSION_NOT_LIVE', 'This session is no longer loaded.')
      return
    }
    try {
      pauseActiveGoal(agent, state)
      if (agent.status === 'running') {
        agent.cancel({ kind: 'user' }, { keepInbox: true })
      }
      await agent.whenIdle()
      if (disposed || states.get(sessionId) !== state) return
      const live = ctx.agents.get(sessionId)
      if (!live || live !== agent) {
        fail(state, 'SESSION_NOT_LIVE', 'This session was closed while pausing.')
        return
      }
      await sendReport(sessionId, state)
    } catch (error) {
      if (states.get(sessionId) === state) {
        fail(state, error?.code ?? 'PAUSE_FAILED', errorMessage(error))
      }
    }
  }

  async function requestPause(sessionId) {
    const agent = requireRootAgent(sessionId)
    const existing = states.get(sessionId)
    if (isBusy(existing)) {
      throw new PauseReportError('PAUSE_BUSY', 'A pause or report operation is already in progress.', 409)
    }
    const running = agent.status === 'running'
    let goal
    try {
      goal = readGoal(agent)
    } catch (error) {
      throw new PauseReportError('GOAL_UNAVAILABLE', errorMessage(error), 409)
    }
    if (!running && !(goal?.phase === 'active' && goal.activation === 'armed')) {
      throw new PauseReportError('NOT_RUNNING', 'There is no running turn or armed goal to pause.', 409)
    }

    const state = {
      sessionId,
      phase: running ? 'waiting-boundary' : 'pausing',
      error: null,
      errorCode: null,
      reportMessageId: null,
      reportSeen: false,
      reportOutcome: null,
      goalPaused: false,
      instructionSent: false,
      lastInstruction: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    states.set(sessionId, state)
    if (state.phase === 'pausing') void beginPause(sessionId, state)
    return snapshot(sessionId)
  }

  async function continueTask(sessionId, instruction) {
    const agent = requireRootAgent(sessionId)
    const existing = states.get(sessionId)
    if (isBusy(existing)) {
      throw new PauseReportError('PAUSE_BUSY', 'A pause or report operation is still in progress.', 409)
    }
    if (agent.status === 'running') {
      throw new PauseReportError('STILL_RUNNING', 'Wait for the paused task to become idle before continuing.', 409)
    }

    let goal
    try {
      goal = readGoal(agent)
    } catch (error) {
      throw new PauseReportError('GOAL_UNAVAILABLE', errorMessage(error), 409)
    }
    const goalPaused = goal?.phase === 'paused'
    const pausedByState = existing?.phase === 'paused'
      || (existing?.phase === 'error' && goal === null)
    if (!goalPaused && !pausedByState) {
      throw new PauseReportError('NOT_PAUSED', 'This task is not paused.', 409)
    }
    if (goalPaused && goal.roundsStarted >= goal.maxGoalRounds) {
      throw new PauseReportError('GOAL_ROUNDS_EXHAUSTED', 'The goal has used all its rounds. Increase maxGoalRounds before continuing.', 409)
    }

    const text = typeof instruction === 'string' ? instruction.trim() : ''
    if (text.length > 8000) {
      throw new PauseReportError('INSTRUCTION_TOO_LONG', 'The new instruction is too long.', 400)
    }

    const state = existing ?? {
      sessionId,
      phase: 'continuing',
      error: null,
      errorCode: null,
      reportMessageId: null,
      reportSeen: false,
      reportOutcome: null,
      goalPaused: false,
      instructionSent: false,
      lastInstruction: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    const previousPhase = existing?.phase
    states.set(sessionId, state)
    state.phase = 'continuing'
    state.error = null
    state.errorCode = null
    state.updatedAt = Date.now()

    let instructionWritten = false
    try {
      if (text !== '') {
        const reuse = previousPhase === 'error'
          && existing.instructionSent === true
          && existing.lastInstruction === text
        if (!reuse) {
          await promptUser(sessionId, continuedInstruction(text), 'queue')
          state.instructionSent = true
          state.lastInstruction = text
        }
        instructionWritten = true
      } else if (!goalPaused) {
        enqueuePluginPrompt(agent, continuePrompt, 'Continue paused task')
      }
      if (goalPaused) {
        const latest = readGoal(agent)
        if (!latest || latest.phase !== 'paused') {
          throw new PauseReportError('GOAL_CHANGED', 'The goal changed before it could be resumed.', 409)
        }
        ctx.goals.resume(agent, { id: latest.id, revision: latest.revision })
      }
      states.delete(sessionId)
      return snapshot(sessionId)
    } catch (error) {
      const prefix = instructionWritten ? '新指令已写入会话，但恢复目标失败：' : '继续任务失败：'
      const code = error instanceof PauseReportError ? error.code : 'CONTINUE_FAILED'
      const status = error instanceof PauseReportError ? error.status : 409
      const wrapped = new PauseReportError(code, `${prefix}${errorMessage(error)}`, status)
      fail(state, code, wrapped.message)
      throw wrapped
    }
  }

  return {
    snapshot,
    requestPause,
    continueTask,
    /**
     * True while a manual pause has taken or is about to take the current turn
     * away from its normal run. A time tracker uses this to freeze that task
     * instead of treating the cancellation as an abnormal completion.
     */
    isPausing(sessionId) {
      const state = states.get(sessionId)
      return state !== undefined
        && (state.phase === 'waiting-boundary' || state.phase === 'pausing' || state.phase === 'reporting')
    },
    /** Recover the raw draft instruction from this plugin's continue prompt. */
    parseContinuation(text) {
      return parseContinuedInstruction(text)
    },
    /** The report turn may only write prose; tools are denied until it ends. */
    blocksTools(agent) {
      if (!agent) return false
      const state = states.get(agent.id)
      return state?.phase === 'reporting' && state.reportSeen === true
    },
    onSessionEvent(session, event) {
      if (disposed || !session || !event) return
      const state = states.get(session.id)
      if (!state) return
      if (event.type === 'step/end' && state.phase === 'waiting-boundary') {
        void beginPause(session.id, state)
        return
      }
      if (event.type === 'user/message' && state.phase === 'reporting'
        && state.reportMessageId !== null
        && event.data?.id === state.reportMessageId) {
        state.reportSeen = true
        state.updatedAt = Date.now()
        return
      }
      if (event.type === 'turn/end' && state.phase === 'reporting' && state.reportSeen) {
        state.reportOutcome = event.data?.reason?.kind ?? 'unknown'
        state.phase = 'paused'
        state.reportEndedAt = Date.now()
        state.updatedAt = Date.now()
      }
    },
    onAgentStatus(agent, status) {
      if (disposed || !agent) return
      const state = states.get(agent.id)
      if (!state) return
      if (status === 'running' && (state.phase === 'paused' || state.phase === 'error')) {
        states.delete(agent.id)
        return
      }
      if (status === 'idle') {
        if (state.phase === 'waiting-boundary') {
          void beginPause(agent.id, state)
          return
        }
        if (state.phase === 'reporting' && state.reportSeen !== true) {
          fail(state, 'REPORT_NOT_DELIVERED', 'The report request was not admitted before the agent became idle. Continue or try pausing again.')
        }
      }
    },
    onInboxDiscarded(agent, message) {
      if (disposed || !agent || !message) return
      const state = states.get(agent.id)
      if (!state || state.phase !== 'reporting' || state.reportSeen === true) return
      if (state.reportMessageId === message.id) {
        fail(state, 'REPORT_NOT_DELIVERED', 'The report request was removed before it ran. Continue or try pausing again.')
      }
    },
    onAgentDisposed(agent) {
      if (agent) states.delete(agent.id)
    },
    onSessionDisposed(session) {
      if (session) states.delete(session.id)
    },
    dispose() {
      disposed = true
      states.clear()
    },
    _states: states,
  }
}
