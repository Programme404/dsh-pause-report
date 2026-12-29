import assert from 'node:assert/strict'
import test from 'node:test'

import {
  CONTINUE_PROMPT,
  REPORT_PROMPT,
  PauseReportError,
  createPauseReportService,
} from '../lib/service.js'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeAgent({ id = 'session-1', status = 'running', origin } = {}) {
  const idle = deferred()
  return {
    id,
    status,
    session: { id, header: { origin } },
    cancelCalls: [],
    idle,
    cancel(cause, options) {
      this.cancelCalls.push({ cause, options })
    },
    followupCalls: [],
    followup(message) {
      this.followupCalls.push(message)
    },
    whenIdle() {
      return this.status === 'idle' ? Promise.resolve() : idle.promise
    },
    finishTurn() {
      if (this.status === 'idle') return
      this.status = 'idle'
      idle.resolve()
    },
  }
}

function activeGoal(overrides = {}) {
  return {
    id: 'goal-1',
    revision: 1,
    phase: 'active',
    activation: 'armed',
    roundsStarted: 0,
    maxGoalRounds: 256,
    objective: 'finish the migration',
    ...overrides,
  }
}

function makeHarness(options = {}) {
  const agent = makeAgent(options.agent)
  const state = { goal: options.goal === undefined ? activeGoal() : options.goal }
  const goalCalls = []
  const prompts = []
  let requestNumber = 0
  let failResumeOnce = options.failResumeOnce === true
  const goals = {
    get(current) {
      return current === agent ? state.goal : undefined
    },
    pause(current, ref) {
      goalCalls.push({ action: 'pause', ref })
      assert.equal(current, agent)
      if (!state.goal || state.goal.phase !== 'active') throw new Error('goal is not active')
      assert.equal(ref.id, state.goal.id)
      assert.equal(ref.revision, state.goal.revision)
      state.goal = { ...state.goal, phase: 'paused', activation: 'disarmed', revision: state.goal.revision + 1 }
      return state.goal
    },
    resume(current, ref) {
      goalCalls.push({ action: 'resume', ref })
      assert.equal(current, agent)
      if (failResumeOnce) {
        failResumeOnce = false
        throw new Error('resume failed')
      }
      if (!state.goal || state.goal.phase !== 'paused') throw new Error('goal is not paused')
      assert.equal(ref.id, state.goal.id)
      assert.equal(ref.revision, state.goal.revision)
      state.goal = { ...state.goal, phase: 'active', activation: 'armed', revision: state.goal.revision + 1 }
      return state.goal
    },
  }
  const sessionController = {
    async prompt(request, signal) {
      assert.ok(signal instanceof AbortSignal)
      prompts.push(request)
      return { accepted: true }
    },
  }
  const ctx = {
    agents: { get: (id) => (id === agent.id ? agent : undefined) },
    goals,
    sessionController,
    logger: { warn() {} },
  }
  const service = createPauseReportService(ctx, {
    newRequestId: () => `req-${++requestNumber}`,
  })
  return {
    agent,
    service,
    goalCalls,
    prompts,
    state,
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

function finishReport(agent, service, reportMessageId) {
  service.onSessionEvent(agent.session, {
    type: 'user/message',
    data: { id: reportMessageId, source: { kind: 'pause-report' } },
  })
  assert.equal(service.snapshot(agent.id).pause.phase, 'reporting')
  service.onSessionEvent(agent.session, {
    type: 'turn/end',
    data: { reason: { kind: 'completed' } },
  })
}

test('soft pause waits for step/end, pauses the goal, cancels, and requests a report', async () => {
  const { agent, service, goalCalls, prompts, state } = makeHarness()
  let snapshot = await service.requestPause(agent.id, 'soft')
  assert.equal(snapshot.pause.phase, 'waiting-boundary')
  assert.equal(goalCalls.length, 0)
  assert.equal(agent.cancelCalls.length, 0)

  service.onSessionEvent(agent.session, { type: 'step/end' })
  await flush()
  assert.equal(goalCalls[0].action, 'pause')
  assert.equal(state.goal.phase, 'paused')
  assert.equal(agent.cancelCalls.length, 1)
  assert.equal(agent.cancelCalls[0].cause.kind, 'user')
  assert.equal(prompts.length, 0)
  assert.equal(agent.followupCalls.length, 0)

  agent.finishTurn()
  await flush()
  assert.equal(prompts.length, 0)
  assert.equal(agent.followupCalls.length, 1)
  const reportMessage = agent.followupCalls[0]
  assert.equal(reportMessage.source.kind, 'pause-report')
  assert.equal(reportMessage.content[0].text, REPORT_PROMPT)
  snapshot = service.snapshot(agent.id)
  assert.equal(snapshot.pause.phase, 'reporting')
  assert.equal(snapshot.canContinue, false)

  finishReport(agent, service, reportMessage.id)
  snapshot = service.snapshot(agent.id)
  assert.equal(snapshot.pause.phase, 'paused')
  assert.equal(snapshot.pause.reportOutcome, 'completed')
  assert.equal(snapshot.canContinue, true)
  assert.equal(agent.status, 'idle')
})

test('hard pause interrupts immediately without waiting for a step boundary', async () => {
  const { agent, service, goalCalls, prompts, state } = makeHarness()
  const snapshot = await service.requestPause(agent.id, 'hard')
  assert.equal(goalCalls[0].action, 'pause')
  assert.equal(state.goal.phase, 'paused')
  assert.equal(agent.cancelCalls.length, 1)
  assert.equal(snapshot.pause.phase, 'pausing')

  service.onSessionEvent(agent.session, { type: 'step/end' })
  await flush()
  assert.equal(goalCalls.length, 1)
  assert.equal(agent.cancelCalls.length, 1)
  assert.equal(prompts.length, 0)
  assert.equal(agent.followupCalls.length, 0)

  agent.finishTurn()
  await flush()
  assert.equal(prompts.length, 0)
  assert.equal(agent.followupCalls.length, 1)
  assert.equal(agent.followupCalls[0].content[0].text, REPORT_PROMPT)
})

test('a report is marked paused only after its own message and turn/end', async () => {
  const { agent, service } = makeHarness()
  await service.requestPause(agent.id, 'hard')
  agent.finishTurn()
  await flush()
  assert.equal(agent.followupCalls.length, 1)
  const reportMessageId = agent.followupCalls[0].id

  service.onSessionEvent(agent.session, {
    type: 'user/message',
    data: { id: 'someone-else', source: { kind: 'user' } },
  })
  service.onSessionEvent(agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  assert.equal(service.snapshot(agent.id).pause.phase, 'reporting')

  service.onSessionEvent(agent.session, {
    type: 'user/message',
    data: { id: reportMessageId, source: { kind: 'pause-report' } },
  })
  assert.equal(service.snapshot(agent.id).pause.phase, 'reporting')
  service.onSessionEvent(agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  assert.equal(service.snapshot(agent.id).pause.phase, 'paused')
})

test('soft pause also works for a long turn without a goal', async () => {
  const { agent, service, goalCalls } = makeHarness({ goal: null })
  await service.requestPause(agent.id, 'soft')
  service.onSessionEvent(agent.session, { type: 'step/end' })
  await flush()
  assert.equal(goalCalls.length, 0)
  assert.equal(agent.cancelCalls.length, 1)
  agent.finishTurn()
  await flush()
  assert.equal(agent.followupCalls.length, 1)
  finishReport(agent, service, agent.followupCalls[0].id)
  const snapshot = service.snapshot(agent.id)
  assert.equal(snapshot.pause.phase, 'paused')
  assert.equal(snapshot.canContinue, true)
})

test('a report request removed before it is admitted becomes a recoverable error', async () => {
  const { agent, service } = makeHarness()
  await service.requestPause(agent.id, 'hard')
  agent.finishTurn()
  await flush()
  const reportMessage = agent.followupCalls[0]
  service.onInboxDiscarded(agent, { id: reportMessage.id })
  const snapshot = service.snapshot(agent.id)
  assert.equal(snapshot.pause.phase, 'error')
  assert.equal(snapshot.pause.errorCode, 'REPORT_NOT_DELIVERED')
  assert.equal(snapshot.canContinue, true)

  await service.continueTask(agent.id, '重新继续')
  assert.equal(agent.followupCalls.length, 1)
  assert.equal(service.snapshot(agent.id).pause, null)
})

test('an idle edge without an admitted report request does not leave the controls busy', async () => {
  const { agent, service } = makeHarness()
  await service.requestPause(agent.id, 'hard')
  agent.finishTurn()
  await flush()
  service.onAgentStatus(agent, 'idle')
  const snapshot = service.snapshot(agent.id)
  assert.equal(snapshot.pause.phase, 'error')
  assert.equal(snapshot.pause.errorCode, 'REPORT_NOT_DELIVERED')
  assert.equal(snapshot.busy, false)
})

test('a lost report without a goal remains recoverable from the error state', async () => {
  const { agent, service, prompts } = makeHarness({ goal: null })
  await service.requestPause(agent.id, 'hard')
  agent.finishTurn()
  await flush()
  service.onInboxDiscarded(agent, { id: agent.followupCalls[0].id })
  const snapshot = service.snapshot(agent.id)
  assert.equal(snapshot.pause.phase, 'error')
  assert.equal(snapshot.canContinue, true)
  await service.continueTask(agent.id, '重新继续')
  assert.equal(prompts.length, 1)
  assert.equal(service.snapshot(agent.id).pause, null)
})

test('continuing with new instructions injects them into the same Session, then resumes the paused goal', async () => {
  const { agent, service, goalCalls, prompts, state } = makeHarness()
  await service.requestPause(agent.id, 'hard')
  agent.finishTurn()
  await flush()
  finishReport(agent, service, agent.followupCalls[0].id)
  assert.equal(state.goal.phase, 'paused')

  await service.continueTask(agent.id, '先处理 UI，再继续迁移')
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].sessionId, agent.id)
  assert.equal(prompts[0].mode, 'queue')
  assert.match(prompts[0].content[0].text, /先处理 UI，再继续迁移/)
  assert.equal(goalCalls.at(-1).action, 'resume')
  assert.equal(state.goal.phase, 'active')
  assert.equal(service.snapshot(agent.id).pause, null)
})

test('a partial continue can retry resume without duplicating the accepted instruction', async () => {
  const { agent, service, prompts, state } = makeHarness({
    agent: { status: 'idle' },
    goal: activeGoal({ phase: 'paused', activation: 'disarmed' }),
    failResumeOnce: true,
  })
  await assert.rejects(
    () => service.continueTask(agent.id, '只改测试'),
    (error) => error.code === 'CONTINUE_FAILED' && /新指令已写入会话/.test(error.message),
  )
  assert.equal(prompts.length, 1)
  assert.equal(service.snapshot(agent.id).pause.phase, 'error')
  assert.equal(state.goal.phase, 'paused')

  await service.continueTask(agent.id, '只改测试')
  assert.equal(prompts.length, 1)
  assert.equal(state.goal.phase, 'active')
  assert.equal(service.snapshot(agent.id).pause, null)
})

test('continuing without an instruction resumes the paused goal or continues a goal-less task', async () => {
  const first = makeHarness()
  await first.service.requestPause(first.agent.id, 'hard')
  first.agent.finishTurn()
  await flush()
  finishReport(first.agent, first.service, first.agent.followupCalls[0].id)
  await first.service.continueTask(first.agent.id, '')
  assert.equal(first.prompts.length, 0)
  assert.equal(first.goalCalls.at(-1).action, 'resume')
  assert.equal(first.state.goal.phase, 'active')

  const second = makeHarness({ goal: null })
  await second.service.requestPause(second.agent.id, 'hard')
  second.agent.finishTurn()
  await flush()
  finishReport(second.agent, second.service, second.agent.followupCalls[0].id)
  await second.service.continueTask(second.agent.id, '')
  assert.equal(second.prompts.length, 0)
  assert.equal(second.agent.followupCalls.length, 2)
  assert.equal(second.agent.followupCalls[1].content[0].text, CONTINUE_PROMPT)
})

test('manual resume clears the displayed paused state on the next running edge', async () => {
  const { agent, service } = makeHarness()
  await service.requestPause(agent.id, 'hard')
  agent.finishTurn()
  await flush()
  finishReport(agent, service, agent.followupCalls[0].id)
  assert.equal(service.snapshot(agent.id).pause.phase, 'paused')
  agent.status = 'running'
  service.onAgentStatus(agent, 'running')
  assert.equal(service.snapshot(agent.id).pause, null)
})

test('a manually paused goal offers continuation and rejects invalid pause actions', async () => {
  const { agent, service, state } = makeHarness({ agent: { status: 'idle' }, goal: activeGoal({ phase: 'paused', activation: 'disarmed' }) })
  assert.equal(service.snapshot(agent.id).canContinue, true)
  assert.equal(service.snapshot(agent.id).canPause, false)

  await assert.rejects(() => service.requestPause(agent.id, 'hard'), (error) => error instanceof PauseReportError && error.code === 'NOT_RUNNING')
  await assert.rejects(() => service.requestPause(agent.id, 'soft'), (error) => error.code === 'NOT_RUNNING')
  await assert.rejects(() => service.requestPause(agent.id, 'nope'), (error) => error.code === 'INVALID_MODE')

  const subagent = makeHarness({ agent: { origin: 'subagent' } })
  await assert.rejects(() => subagent.service.requestPause(subagent.agent.id, 'hard'), (error) => error.code === 'SUBAGENT_UNSUPPORTED')

  state.goal = activeGoal({ phase: 'paused', roundsStarted: 256, maxGoalRounds: 256 })
  await assert.rejects(() => service.continueTask(agent.id, ''), (error) => error.code === 'GOAL_ROUNDS_EXHAUSTED')
})

test('a goal paused through the existing Goal surface can be continued with a new instruction', async () => {
  const { agent, service, goalCalls, prompts, state } = makeHarness({
    agent: { status: 'idle' },
    goal: activeGoal({ phase: 'paused', activation: 'disarmed' }),
  })
  await service.continueTask(agent.id, '先修这个测试')
  assert.equal(prompts.length, 1)
  assert.match(prompts[0].content[0].text, /先修这个测试/)
  assert.equal(goalCalls.at(-1).action, 'resume')
  assert.equal(state.goal.phase, 'active')
})

test('rejects a concurrent pause while a pause/report flow is in progress', async () => {
  const { agent, service } = makeHarness()
  await service.requestPause(agent.id, 'soft')
  await assert.rejects(() => service.requestPause(agent.id, 'hard'), (error) => error.code === 'PAUSE_BUSY')
  await assert.rejects(() => service.continueTask(agent.id, ''), (error) => error.code === 'PAUSE_BUSY')
})

test('the original failed session is not turned into a fake success', async () => {
  const { agent, service } = makeHarness({ goal: null })
  agent.finishTurn()
  await assert.rejects(() => service.continueTask(agent.id, '继续'), (error) => error.code === 'NOT_PAUSED')
  assert.equal(service.snapshot(agent.id).pause, null)
})
