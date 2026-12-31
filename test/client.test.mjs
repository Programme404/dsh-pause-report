import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const sourcePath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'client.js')

function parseSelector(selector) {
  let rest = selector.trim()
  let tag = null
  const tagMatch = /^([a-zA-Z][\w-]*)/.exec(rest)
  if (tagMatch) {
    tag = tagMatch[1].toUpperCase()
    rest = rest.slice(tagMatch[0].length)
  }
  const attrs = []
  const attrPattern = /\[([\w-]+)(?:="([^"]*)")?\]/g
  let consumed = 0
  let match
  while ((match = attrPattern.exec(rest)) !== null) {
    attrs.push({ name: match[1], value: match[2] ?? null })
    consumed += match[0].length
  }
  if (consumed !== rest.length) return null
  return { tag, attrs }
}

function matches(element, parsed) {
  if (parsed === null) return false
  if (parsed.tag !== null && element.tagName !== parsed.tag) return false
  for (const attr of parsed.attrs) {
    if (!element.hasAttribute(attr.name)) return false
    if (attr.value !== null && element.getAttribute(attr.name) !== attr.value) return false
  }
  return true
}

class FakeText {
  constructor(value) {
    this.nodeType = 3
    this.nodeValue = String(value)
    this.parentNode = null
  }
}

class FakeElement {
  constructor(tagName) {
    this.nodeType = 1
    this.tagName = tagName.toUpperCase()
    this.childNodes = []
    this.attributes = new Map()
    this.dataset = {}
    this.parentNode = null
    this.hidden = false
    this.disabled = false
    this.listeners = new Map()
  }

  appendChild(node) {
    if (node.parentNode) node.parentNode.removeChild(node)
    node.parentNode = this
    this.childNodes.push(node)
    return node
  }

  insertBefore(node, reference) {
    if (node.parentNode) node.parentNode.removeChild(node)
    let index = this.childNodes.length
    if (reference !== null && reference !== undefined) {
      index = this.childNodes.indexOf(reference)
      if (index < 0) throw new Error('reference node is not a child')
    }
    node.parentNode = this
    this.childNodes.splice(index, 0, node)
    return node
  }

  removeChild(node) {
    const index = this.childNodes.indexOf(node)
    if (index < 0) throw new Error('node is not a child')
    this.childNodes.splice(index, 1)
    node.parentNode = null
    return node
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this)
  }

  get children() {
    return this.childNodes.filter((node) => node.nodeType === 1)
  }

  get firstChild() {
    return this.childNodes[0] ?? null
  }

  get lastElementChild() {
    const children = this.children
    return children[children.length - 1] ?? null
  }

  get nextElementSibling() {
    if (!this.parentNode) return null
    const siblings = this.parentNode.children
    const index = siblings.indexOf(this)
    return index >= 0 ? siblings[index + 1] ?? null : null
  }

  get textContent() {
    return this.childNodes
      .map((node) => node.nodeType === 3 ? node.nodeValue : node.textContent)
      .join('')
  }

  set textContent(value) {
    this.childNodes = []
    if (value !== '') this.appendChild(new FakeText(value))
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value))
  }

  getAttribute(name) {
    const value = this.attributes.get(name)
    return value === undefined ? null : value
  }

  hasAttribute(name) {
    return this.attributes.has(name)
  }

  removeAttribute(name) {
    this.attributes.delete(name)
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, [])
    this.listeners.get(type).push(listener)
  }

  dispatch(type, event) {
    for (const listener of this.listeners.get(type) ?? []) listener(event)
  }

  click() {
    this.dispatch('click', { type: 'click', preventDefault() {} })
  }

  querySelectorAll(selector) {
    const parsed = parseSelector(selector)
    const found = []
    const walk = (element) => {
      for (const child of element.children) {
        if (matches(child, parsed)) found.push(child)
        walk(child)
      }
    }
    walk(this)
    return found
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

function createDocument() {
  const head = new FakeElement('head')
  const body = new FakeElement('body')
  return {
    head,
    body,
    documentElement: { lang: 'zh-CN' },
    createElement(tagName) {
      return new FakeElement(tagName)
    },
    createElementNS(_namespace, tagName) {
      return new FakeElement(tagName)
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null
    },
    querySelectorAll(selector) {
      return [...head.querySelectorAll(selector), ...body.querySelectorAll(selector)]
    },
  }
}

function createMutationObserver() {
  const observers = new Set()
  class MutationObserver {
    constructor(callback) {
      this.callback = callback
      this.active = false
      observers.add(this)
    }

    observe() {
      this.active = true
    }

    disconnect() {
      this.active = false
      observers.delete(this)
    }
  }
  return {
    MutationObserver,
    trigger() {
      for (const observer of [...observers]) {
        if (observer.active) observer.callback([])
      }
    },
  }
}

function createComposer(document) {
  const outer = new FakeElement('div')
  const card = new FakeElement('div')
  card.setAttribute('data-composer-card', '')
  card.setAttribute('data-composer-session', 'session-test')
  const overlay = new FakeElement('div')
  overlay.setAttribute('data-composer-overlay', '')
  const editor = new FakeElement('div')
  const row = new FakeElement('div')
  const tools = new FakeElement('div')
  const trailing = new FakeElement('div')
  const standardControls = new FakeElement('div')
  const activity = new FakeElement('div')
  const primary = new FakeElement('button')
  primary.setAttribute('aria-label', '发送')
  trailing.appendChild(standardControls)
  trailing.appendChild(activity)
  trailing.appendChild(primary)
  row.appendChild(tools)
  row.appendChild(trailing)
  card.appendChild(overlay)
  card.appendChild(editor)
  card.appendChild(row)
  outer.appendChild(card)
  const dock = new FakeElement('div')
  dock.setAttribute('data-composer-dock', '')
  outer.appendChild(dock)
  document.body.appendChild(outer)
  return { card, row, trailing, primary, activity, standardControls, dock }
}

function createReactHarness() {
  let current = null

  function depsChanged(previous, next) {
    if (next === undefined) return true
    if (!Array.isArray(previous) || previous.length !== next.length) return true
    return next.some((value, index) => !Object.is(value, previous[index]))
  }

  const React = {
    createElement(type, props, ...children) {
      return {
        type,
        props: {
          ...(props ?? {}),
          ...(children.length === 0
            ? {}
            : { children: children.length === 1 ? children[0] : children }),
        },
      }
    },
    useState(initial) {
      const renderer = current
      const index = renderer.cursor++
      if (renderer.hooks[index] === undefined) {
        renderer.hooks[index] = { value: typeof initial === 'function' ? initial() : initial }
      }
      const hook = renderer.hooks[index]
      return [hook.value, (next) => {
        const value = typeof next === 'function' ? next(hook.value) : next
        if (Object.is(value, hook.value)) return
        hook.value = value
        renderer.schedule()
      }]
    },
    useEffect(effect, deps) {
      const renderer = current
      const index = renderer.cursor++
      const hook = renderer.hooks[index] ?? {}
      renderer.hooks[index] = hook
      if (depsChanged(hook.deps, deps)) renderer.pending.push({ hook, effect, deps })
    },
    useRef(initial) {
      const renderer = current
      const index = renderer.cursor++
      if (renderer.hooks[index] === undefined) renderer.hooks[index] = { current: initial }
      return renderer.hooks[index]
    },
  }

  function createRenderer(Component, props) {
    const hooks = []
    let cursor = 0
    let pending = []
    let mounted = true
    let scheduled = false
    let error = null
    let result = null

    const renderer = {
      hooks,
      get cursor() { return cursor },
      set cursor(value) { cursor = value },
      get pending() { return pending },
      get error() { return error },
      get result() { return result },
      schedule,
      unmount,
    }

    function render() {
      if (!mounted) return
      cursor = 0
      pending = []
      current = renderer
      try {
        result = Component(props)
      } catch (failure) {
        error = failure
        throw failure
      } finally {
        current = null
      }
      const effects = pending
      pending = []
      for (const item of effects) {
        if (typeof item.hook.cleanup === 'function') item.hook.cleanup()
        const cleanup = item.effect()
        item.hook.cleanup = typeof cleanup === 'function' ? cleanup : undefined
        item.hook.deps = item.deps
      }
    }

    function schedule() {
      if (!mounted || scheduled) return
      scheduled = true
      queueMicrotask(() => {
        scheduled = false
        if (!mounted) return
        try {
          render()
        } catch (failure) {
          error = failure
        }
      })
    }

    function unmount() {
      if (!mounted) return
      mounted = false
      for (const hook of hooks) {
        if (typeof hook?.cleanup === 'function') hook.cleanup()
      }
    }

    render()
    return renderer
  }

  return { React, createRenderer }
}

async function waitFor(renderer, predicate, label, timeout = 1000) {
  const started = Date.now()
  while (true) {
    if (renderer.error) throw renderer.error
    if (predicate()) return
    if (Date.now() - started > timeout) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function loadClient(fetch, document, MutationObserver) {
  let definition
  const window = { __ModuleLoader__: { load(loaded) { definition = loaded } } }
  const context = {
    window,
    document,
    MutationObserver,
    fetch,
    setTimeout,
    clearTimeout,
    console,
  }
  vm.createContext(context)
  vm.runInContext(fs.readFileSync(sourcePath, 'utf8'), context, { filename: sourcePath })
  assert.ok(definition, 'client module did not register')

  const react = createReactHarness()
  const plugin = definition.factory((name) => {
    assert.equal(name, 'react')
    return react.React
  })
  const components = new Map()
  const registrations = []
  plugin.apply({
    effect(setup) {
      setup()
    },
    locale: {
      register() { return () => {} },
      bind() { return undefined },
    },
    slots: {
      inject(_name, callback) { return callback() },
      register(options, component) {
        components.set(options.id, component)
        registrations.push({ options, component })
        return () => {}
      },
    },
  })
  return { components, registrations, react }
}

function createPauseReportFetch({ useOfficialButton = false } = {}) {
  const officialButton = useOfficialButton === true
  let snapshot = {
    ok: true,
    supported: true,
    live: true,
    running: true,
    goal: null,
    pause: null,
    canPause: true,
    canContinue: false,
    busy: false,
    useOfficialButton: officialButton,
  }
  const posts = []
  const fetch = async (url, init) => {
    if (url.startsWith('api/pause-report/state')) {
      return { ok: true, status: 200, json: async () => snapshot }
    }
    if (url === 'api/pause-report/pause') {
      posts.push({ action: 'pause', body: JSON.parse(init.body) })
      snapshot = {
        ok: true,
        supported: true,
        live: true,
        running: false,
        goal: null,
        pause: {
          phase: 'paused',
          error: null,
          errorCode: null,
          reportOutcome: 'completed',
          reportReady: true,
        },
        canPause: false,
        canContinue: true,
        busy: false,
        useOfficialButton: officialButton,
      }
      return { ok: true, status: 200, json: async () => snapshot }
    }
    if (url === 'api/pause-report/continue') {
      posts.push({ action: 'continue', body: JSON.parse(init.body) })
      snapshot = {
        ok: true,
        supported: true,
        live: true,
        running: true,
        goal: null,
        pause: null,
        canPause: true,
        canContinue: false,
        busy: false,
        useOfficialButton: officialButton,
      }
      return { ok: true, status: 200, json: async () => snapshot }
    }
    throw new Error(`unexpected fetch: ${url}`)
  }
  return { fetch, posts }
}

test('adds a pause/continue icon before the native send button and hides the dock controls', async (t) => {
  const document = createDocument()
  const composer = createComposer(document)
  const mutations = createMutationObserver()
  let draft = ''
  const setDraftCalls = []
  const { fetch, posts } = createPauseReportFetch()

  const { components, registrations, react } = loadClient(fetch, document, mutations.MutationObserver)
  assert.equal(registrations.some((entry) => entry.options.name === 'conversation.composer.dock'), false)
  const registration = registrations.find((entry) => entry.options.name === 'conversation.input.right')
  assert.ok(registration)
  const Toggle = components.get('pause-report-toggle')
  assert.ok(Toggle)

  const inputActions = {
    setDraft(value) {
      draft = value
      setDraftCalls.push(value)
    },
  }
  const renderer = react.createRenderer(Toggle, {
    sessionId: 'session-test',
    useSession: (selector) => selector({ running: true }),
    useInput: (selector) => selector({ draft }),
    inputActions,
  })
  t.after(() => renderer.unmount())

  const button = () => document.querySelector('[data-pause-report-toggle]')
  await waitFor(
    renderer,
    () => button() !== null
      && button().hidden === false
      && button().getAttribute('data-mode') === 'pause',
    'pause toggle',
  )
  assert.equal(renderer.result, null)
  const toggle = button()
  assert.equal(toggle.parentNode, composer.trailing)
  assert.equal(toggle.nextElementSibling, composer.primary)
  const trailingChildren = composer.trailing.children
  assert.equal(trailingChildren.length, 4)
  assert.equal(trailingChildren[0], composer.standardControls)
  assert.equal(trailingChildren[1], composer.activity)
  assert.equal(trailingChildren[2], toggle)
  assert.equal(trailingChildren[3], composer.primary)
  assert.equal(toggle.getAttribute('aria-label'), '本步后暂停')
  assert.equal(toggle.disabled, false)
  assert.ok(toggle.querySelector('svg'))

  toggle.click()
  await waitFor(
    renderer,
    () => button().getAttribute('data-mode') === 'continue'
      && button().disabled === false
      && button().getAttribute('aria-label') === '继续任务',
    'continue toggle after pause',
  )
  assert.deepEqual(posts[0], { action: 'pause', body: { sessionId: 'session-test' } })

  const removed = button()
  removed.remove()
  mutations.trigger()
  await waitFor(renderer, () => button() !== null && button().parentNode === composer.trailing, 'toggle reinsertion')
  assert.equal(button().nextElementSibling, composer.primary)

  draft = '请继续前先检查测试'
  renderer.schedule()
  await waitFor(
    renderer,
    () => button().getAttribute('aria-label') === '注入指令并继续',
    'continue label with draft',
  )
  button().click()
  await waitFor(
    renderer,
    () => posts.length === 2
      && button() !== null
      && button().getAttribute('data-mode') === 'pause',
    'continue action',
  )
  assert.deepEqual(posts[1], {
    action: 'continue',
    body: { sessionId: 'session-test', instruction: '请继续前先检查测试' },
  })
  assert.deepEqual(setDraftCalls, [''])

  renderer.unmount()
  assert.equal(document.querySelector('[data-pause-report-toggle]'), null)
})

test('falls back to the official slot button when the native composer DOM cannot be targeted', async (t) => {
  const document = createDocument()
  const composer = createComposer(document)
  composer.primary.remove()
  const mutations = createMutationObserver()
  const { fetch, posts } = createPauseReportFetch()
  const { components, react } = loadClient(fetch, document, mutations.MutationObserver)
  const Toggle = components.get('pause-report-toggle')
  assert.ok(Toggle)
  let draft = ''
  const renderer = react.createRenderer(Toggle, {
    sessionId: 'session-test',
    useSession: (selector) => selector({ running: true }),
    useInput: (selector) => selector({ draft }),
    inputActions: { setDraft(value) { draft = value } },
  })
  t.after(() => renderer.unmount())

  await waitFor(
    renderer,
    () => renderer.result?.type === 'button',
    'slot fallback button',
    3000,
  )
  const fallback = renderer.result
  assert.equal(document.querySelector('[data-pause-report-toggle]'), null)
  assert.equal(fallback.props.className, 'dsh-pause-report-toggle')
  assert.equal(fallback.props['data-pause-report-toggle'], '')
  assert.equal(fallback.props['data-pause-report-fallback'], '')
  assert.equal(fallback.props['aria-label'], '本步后暂停')
  assert.equal(fallback.props['data-mode'], 'pause')
  assert.equal(fallback.props.disabled, false)
  assert.equal(fallback.props.children.type, 'svg')
  assert.equal(typeof fallback.props.onMouseDown, 'function')
  assert.equal(typeof fallback.props.onClick, 'function')

  fallback.props.onClick()
  await waitFor(renderer, () => posts.length === 1, 'fallback pause action')
  assert.deepEqual(posts[0], { action: 'pause', body: { sessionId: 'session-test' } })
  await waitFor(
    renderer,
    () => renderer.result?.type === 'button'
      && renderer.result.props['data-mode'] === 'continue'
      && renderer.result.props['aria-label'] === '继续任务',
    'fallback continue mode',
  )

  // Once the slot fallback is active this mount keeps it; restoring the native
  // button must not leave two controls in the composer.
  composer.trailing.appendChild(composer.primary)
  mutations.trigger()
  await new Promise((resolve) => setTimeout(resolve, 120))
  assert.equal(document.querySelector('[data-pause-report-toggle]'), null)
  assert.equal(renderer.result?.type, 'button')
})

test('uses the official slot button from the start when configured', async (t) => {
  const document = createDocument()
  const composer = createComposer(document)
  const mutations = createMutationObserver()
  const { fetch, posts } = createPauseReportFetch({ useOfficialButton: true })
  const { components, react } = loadClient(fetch, document, mutations.MutationObserver)
  const Toggle = components.get('pause-report-toggle')
  assert.ok(Toggle)
  let draft = ''
  const renderer = react.createRenderer(Toggle, {
    sessionId: 'session-test',
    useSession: (selector) => selector({ running: true }),
    useInput: (selector) => selector({ draft }),
    inputActions: { setDraft(value) { draft = value } },
  })
  t.after(() => renderer.unmount())

  await waitFor(
    renderer,
    () => renderer.result?.type === 'button',
    'configured official button',
  )
  assert.equal(renderer.result.props['data-pause-report-official'], '')
  assert.equal(renderer.result.props['data-pause-report-fallback'], undefined)
  assert.equal(renderer.result.props['aria-label'], '本步后暂停')
  assert.equal(renderer.result.props.disabled, false)

  // A valid native anchor exists, but configured-official mode must never use
  // it. Wait past the DOM injection window to catch an unwanted insertion.
  await new Promise((resolve) => setTimeout(resolve, 900))
  assert.equal(document.querySelector('[data-pause-report-toggle]'), null)
  assert.equal(renderer.result?.type, 'button')
  assert.equal(renderer.result.props['data-pause-report-official'], '')

  renderer.result.props.onClick()
  await waitFor(renderer, () => posts.length === 1, 'configured official pause action')
  assert.deepEqual(posts[0], { action: 'pause', body: { sessionId: 'session-test' } })
  await waitFor(
    renderer,
    () => renderer.result?.type === 'button'
      && renderer.result.props['data-mode'] === 'continue'
      && renderer.result.props['aria-label'] === '继续任务',
    'configured official continue mode',
  )
})
