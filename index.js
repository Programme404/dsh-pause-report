import { PauseReportError, createPauseReportService } from './lib/service.js'

export const inject = ['agents', 'goals', 'sessionController', 'tools', 'webServer']

const ROUTE_PREFIX = '/api/pause-report'
const MAX_SESSION_ID_CHARS = 256
const MAX_BODY_BYTES = 32 * 1024

class RequestError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

function isValidSessionId(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_SESSION_ID_CHARS
    && !/[\u0000-\u001f\u007f]/.test(value)
}

function isLoopbackAddress(address) {
  if (typeof address !== 'string') return false
  let normalized = address.toLowerCase()
  if (normalized.startsWith('::ffff:')) normalized = normalized.slice(7)
  if (normalized === '::1') return true
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(normalized)
  return match !== null && match.slice(1).every((part) => Number(part) <= 255)
}

function isLoopbackHostname(hostname) {
  if (hostname === 'localhost') return true
  return isLoopbackAddress(hostname.replace(/^\[|\]$/g, ''))
}

function isLoopbackRequest(req) {
  if (!isLoopbackAddress(req.socket?.remoteAddress)) return false
  const host = req.headers?.host
  if (typeof host !== 'string') return false
  let hostUrl
  try {
    hostUrl = new URL(`http://${host}`)
  } catch {
    return false
  }
  if (!isLoopbackHostname(hostUrl.hostname.toLowerCase())) return false
  if (req.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = req.headers.origin
  if (origin === undefined) return true
  try {
    return new URL(origin).host === hostUrl.host
  } catch {
    return false
  }
}

function isOwnerPeer(peer) {
  try {
    return peer?.principal?.kind === 'owner'
  } catch {
    return false
  }
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(payload))
}

function contentTypeOf(req) {
  return String(req.headers?.['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase()
}

async function readJsonBody(req) {
  if (contentTypeOf(req) !== 'application/json') {
    throw new RequestError(415, 'CONTENT_TYPE', 'Use application/json for this action.')
  }
  const chunks = []
  let size = 0
  try {
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
      size += buffer.byteLength
      if (size > MAX_BODY_BYTES) {
        throw new RequestError(413, 'BODY_TOO_LARGE', 'The request body is too large.')
      }
      chunks.push(buffer)
    }
  } catch (error) {
    if (error instanceof RequestError) throw error
    throw new RequestError(400, 'INVALID_BODY', 'The request body could not be read.')
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  if (raw.trim() === '') throw new RequestError(400, 'INVALID_BODY', 'A JSON body is required.')
  try {
    return JSON.parse(raw)
  } catch {
    throw new RequestError(400, 'INVALID_BODY', 'The request body is not valid JSON.')
  }
}

function requestSessionId(value) {
  const sessionId = new URL(value ?? '/', 'http://localhost').searchParams.get('sessionId') ?? ''
  if (!isValidSessionId(sessionId)) {
    throw new RequestError(400, 'INVALID_SESSION', 'invalid sessionId')
  }
  return sessionId
}

function sendFailure(ctx, res, error) {
  if (error instanceof RequestError || error instanceof PauseReportError) {
    sendJson(res, error.status, {
      ok: false,
      error: error.code,
      message: error.message,
    })
    return
  }
  ctx.logger?.warn?.(`pause-report: request failed: ${error?.stack ?? error}`)
  sendJson(res, 500, {
    ok: false,
    error: 'INTERNAL',
    message: String(error?.message ?? error),
  })
}

function stateResponse(service, sessionId) {
  return { ok: true, ...service.snapshot(sessionId) }
}

function createRoutes(ctx, service) {
  return [
    {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/state`,
      auth: 'required',
      handler: async (req, res, peer) => {
        if (!isLoopbackRequest(req) || !isOwnerPeer(peer)) {
          sendJson(res, 403, { ok: false, error: 'FORBIDDEN', message: 'only loopback same-origin requests are accepted' })
          return
        }
        if (req.method !== 'GET') {
          sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED', message: 'use GET' })
          return
        }
        try {
          const sessionId = requestSessionId(req.url)
          sendJson(res, 200, stateResponse(service, sessionId))
        } catch (error) {
          sendFailure(ctx, res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/pause`,
      auth: 'required',
      handler: async (req, res, peer) => {
        if (!isLoopbackRequest(req) || !isOwnerPeer(peer)) {
          sendJson(res, 403, { ok: false, error: 'FORBIDDEN', message: 'only loopback same-origin requests are accepted' })
          return
        }
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED', message: 'use POST' })
          return
        }
        try {
          const body = await readJsonBody(req)
          if (!isValidSessionId(body?.sessionId)) {
            throw new RequestError(400, 'INVALID_SESSION', 'invalid sessionId')
          }
          // Older clients sent mode; only the former step-boundary mode remains accepted.
          if (body.mode !== undefined && body.mode !== 'soft') {
            throw new RequestError(400, 'INVALID_MODE', 'mode must be "soft" when provided')
          }
          const state = await service.requestPause(body.sessionId)
          sendJson(res, 200, { ok: true, ...state })
        } catch (error) {
          sendFailure(ctx, res, error)
        }
      },
    },
    {
      kind: 'exact',
      path: `${ROUTE_PREFIX}/continue`,
      auth: 'required',
      handler: async (req, res, peer) => {
        if (!isLoopbackRequest(req) || !isOwnerPeer(peer)) {
          sendJson(res, 403, { ok: false, error: 'FORBIDDEN', message: 'only loopback same-origin requests are accepted' })
          return
        }
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED', message: 'use POST' })
          return
        }
        try {
          const body = await readJsonBody(req)
          if (!isValidSessionId(body?.sessionId)) {
            throw new RequestError(400, 'INVALID_SESSION', 'invalid sessionId')
          }
          if (body.instruction !== undefined && typeof body.instruction !== 'string') {
            throw new RequestError(400, 'INVALID_INSTRUCTION', 'instruction must be a string')
          }
          const state = await service.continueTask(body.sessionId, body.instruction ?? '')
          sendJson(res, 200, { ok: true, ...state })
        } catch (error) {
          sendFailure(ctx, res, error)
        }
      },
    },
  ]
}

export function apply(ctx, config = {}) {
  const service = createPauseReportService(ctx, {
    reportPrompt: config.reportPrompt,
    continuePrompt: config.continuePrompt,
  })

  if (typeof ctx.provide === 'function') {
    // Optional coordination surface for plugins such as time expectation.
    // Consumers read it with ctx.get('pauseReport') so they keep working when
    // this plugin is disabled.
    ctx.provide('pauseReport', {
      isPausing: (sessionId) => service.isPausing(sessionId),
      parseContinuation: (text) => service.parseContinuation(text),
    })
  }

  ctx.effect(() => () => service.dispose(), 'pause-report: service')
  ctx.effect(
    () => ctx.on('session/event', (session, event) => service.onSessionEvent(session, event)),
    'pause-report: session events',
  )
  ctx.effect(
    () => ctx.on('agent/status', ({ agent, status }) => service.onAgentStatus(agent, status)),
    'pause-report: agent status',
  )
  ctx.effect(
    () => ctx.on('agent/disposed', ({ agent }) => service.onAgentDisposed(agent)),
    'pause-report: agent disposal',
  )
  ctx.effect(
    () => ctx.on('agent/inbox/discarded', ({ agent, message }) => service.onInboxDiscarded(agent, message)),
    'pause-report: discarded report request',
  )
  ctx.effect(
    () => ctx.on('session/disposed', (session) => service.onSessionDisposed(session)),
    'pause-report: session disposal',
  )
  ctx.effect(
    () => ctx.tools.guard((execution) => {
      if (service.blocksTools(execution.agent)) {
        return '当前任务已暂停，正在生成绩效汇报。汇报轮不能调用工具；请直接输出当前成果汇报。'
      }
      return undefined
    }),
    'pause-report: report turn is tool-free',
  )
  ctx.effect(() => {
    const disposers = createRoutes(ctx, service)
      .map((route) => ctx.webServer.register(route))
    return () => {
      for (const dispose of disposers.splice(0)) dispose()
    }
  }, 'pause-report: routes')
}
