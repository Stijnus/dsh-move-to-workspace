import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { chmod, mkdtemp, mkdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import * as plugin from '../index.js'

function fakeResponse() {
  return {
    status: undefined,
    headers: undefined,
    body: undefined,
    writableEnded: false,
    headersSent: false,
    writeHead(status, headers) {
      this.status = status
      this.headers = headers
      this.headersSent = true
    },
    end(body) {
      this.body = body
      this.writableEnded = true
    },
  }
}

function captureRoute({ admit = () => ({ rejection: 401 }), ...services } = {}) {
  let route
  const routes = []
  const ctx = {
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    webServer: {
      register(value) {
        routes.push(value)
        if (value.path === '/move-to-workspace') route = value
        return () => {}
      },
    },
    connection: { admit },
    logger: { warn() {} },
    ...services,
  }
  plugin.apply(ctx)
  route.routes = routes
  return route
}

function request(method, contentType, body) {
  const req = new EventEmitter()
  req.method = method
  req.headers = contentType === undefined ? {} : { 'content-type': contentType }
  req.resume = () => {}
  return { req, emit: () => {
    if (body !== undefined) req.emit('data', Buffer.from(body))
    req.emit('end')
  } }
}

test('exports the Harness plugin contract', () => {
  assert.equal(plugin.name, 'move-to-workspace')
  assert.equal(typeof plugin.apply, 'function')
  for (const service of ['connection', 'webServer', 'workspaceRegistry', 'sessionPersistence', 'sessionQuery']) {
    assert.ok(plugin.inject.includes(service), `inject includes ${service}`)
  }
})

test('rewriteSessionReferences retargets only the moved Session delivery marker', () => {
  const events = [
    { type: 'user/message', seq: 0, time: 1, data: { content: [{ type: 'text', text: 'session-old stays quoted here' }], source: { kind: 'user' } }, surfaceOp: 'append' },
    { type: 'session-log-deepseek/delivery-accepted', seq: 1, time: 2, data: { sessionId: 'session-old', sessionFormatVersion: 4, throughSeq: 0 } },
    { type: 'session-log-deepseek/delivery-accepted', seq: 2, time: 3, data: { sessionId: 'session-ancestor', sessionFormatVersion: 4, throughSeq: 1 } },
  ]
  const rewritten = plugin.rewriteSessionReferences(events, 'session-old', 'session-new')
  assert.equal(rewritten[0], events[0])
  assert.equal(rewritten[0].data.content[0].text, 'session-old stays quoted here')
  assert.equal(rewritten[1].data.sessionId, 'session-new')
  assert.equal(rewritten[1].seq, 1)
  assert.equal(rewritten[1].data.throughSeq, 0)
  assert.equal(rewritten[2].data.sessionId, 'session-ancestor')
  assert.equal(events[1].data.sessionId, 'session-old')
})

test('planOrganization groups by project folder and infers from titles', () => {
  const home = '/home/u'
  const workspaces = [
    { id: 'w1', title: 'default-workspace', path: '/home/u/dev/default-workspace' },
    { id: 'w2', title: 'composer-predictions', path: '/home/u/dev/default-workspace/composer-predictions' },
    { id: 'w3', title: 'werfregistratie-demo', path: '/home/u/GitHub/werfregistratie-demo' },
  ]
  const projects = [
    { path: '/home/u/dev/default-workspace/composer-predictions', title: 'composer-predictions' },
    { path: '/home/u/GitHub/dsh-moodboard', title: 'dsh-moodboard' },
    { path: '/home/u/GitHub/werfregistratie-demo', title: 'werfregistratie-demo' },
  ]
  const sessions = [
    { sessionId: 's1', title: 'Composer predictions tab completion', cwd: '/home/u/dev/default-workspace', origin: null, archived: false, workspaceId: 'w1' },
    { sessionId: 's2', title: 'DSH moodboard plugin for agent style guides', cwd: '/home/u/dev/default-workspace', origin: null, archived: false, workspaceId: 'w1' },
    { sessionId: 's3', title: 'Frontend review', cwd: '/home/u/GitHub/werfregistratie-demo', origin: null, archived: false, workspaceId: 'w3' },
    { sessionId: 's4', title: 'New project chat', cwd: '/home/u/GitHub/new-project', origin: null, archived: false, workspaceId: null },
    { sessionId: 's5', title: 'home chatter', cwd: '/home/u', origin: null, archived: false, workspaceId: null },
    { sessionId: 's6', title: 'subagent child', cwd: '/home/u/dev/default-workspace', origin: 'subagent', archived: false, workspaceId: null },
    { sessionId: 's7', title: 'Archived composer chat', cwd: '/home/u/dev/default-workspace', origin: null, archived: true, workspaceId: 'w1' },
    { sessionId: 's8', title: 'Plugin notes', cwd: '/home/u/dev/default-workspace', origin: null, archived: false, workspaceId: 'w1' },
  ]
  const plan = plugin.planOrganization({ home, sessions, workspaces, projects })
  assert.equal(plan.summary.considered, 6)
  const byPath = Object.fromEntries(plan.targets.map((target) => [target.path, target]))
  const composer = byPath['/home/u/dev/default-workspace/composer-predictions']
  assert.ok(composer, 'composer target present')
  assert.equal(composer.action, 'reuse')
  assert.deepEqual(composer.sessions.map((session) => [session.sessionId, session.mode]), [['s1', 'move']])
  const moodboard = byPath['/home/u/GitHub/dsh-moodboard']
  assert.ok(moodboard, 'moodboard target present')
  assert.equal(moodboard.action, 'create')
  assert.deepEqual(moodboard.sessions.map((session) => [session.sessionId, session.mode]), [['s2', 'move']])
  const fresh = byPath['/home/u/GitHub/new-project']
  assert.ok(fresh, 'folder without a workspace becomes a create target')
  assert.deepEqual(fresh.sessions.map((session) => [session.sessionId, session.mode]), [['s4', 'attach']])
  const stayIds = plan.stays.map((entry) => entry.sessionId)
  assert.ok(stayIds.includes('s3'), 'already grouped conversation stays')
  assert.ok(stayIds.includes('s5'), 'generic home folder stays')
  assert.ok(!stayIds.includes('s6') && !stayIds.includes('s7'), 'subagent and archived conversations are excluded')
  for (const target of plan.targets) {
    assert.notEqual(target.path, '/home/u/dev/default-workspace', 'a catch-all workspace is never a target')
  }
})

test('tokenizeProjectText normalizes plural words and drops glue words', () => {
  const tokens = plugin.tokenizeProjectText('DSH plugin for conversation workspaces')
  assert.ok(tokens.has('conversation'))
  assert.ok(tokens.has('workspace'))
  assert.ok(!tokens.has('for'))
})

test('registers the move and organize endpoints', () => {
  const route = captureRoute()
  assert.deepEqual(route.routes.map((candidate) => [candidate.kind, candidate.path]), [
    ['exact', '/move-to-workspace'],
    ['exact', '/organize'],
    ['exact', '/delete-session'],
  ])
  assert.equal(typeof route.handler, 'function')
  assert.equal(typeof route.routes[1].handler, 'function')
  assert.equal(typeof route.routes[2].handler, 'function')
})

test('refuses an unauthenticated call before reading the body', async () => {
  const route = captureRoute()
  const { req } = request('POST', 'application/json', '{}')
  const res = fakeResponse()
  await route.handler(req, res)
  assert.equal(res.status, 401)
  assert.equal(JSON.parse(res.body).code, 'unauthorized')
})

test('refuses non-POST methods', async () => {
  const route = captureRoute()
  const { req } = request('GET')
  const res = fakeResponse()
  await route.handler(req, res)
  assert.equal(res.status, 405)
  assert.equal(JSON.parse(res.body).code, 'method-not-allowed')
})

test('refuses a non-JSON body from the owner', async () => {
  const route = captureRoute({ admit: () => ({ peer: { principal: { kind: 'owner' } } }) })
  const { req } = request('POST', 'text/plain', '{}')
  const res = fakeResponse()
  await route.handler(req, res)
  assert.equal(res.status, 415)
  assert.equal(JSON.parse(res.body).code, 'unsupported-media-type')
})

test('rejects a JSON body without both identifiers', async () => {
  const route = captureRoute({ admit: () => ({ peer: { principal: { kind: 'owner' } } }) })
  const { req, emit } = request('POST', 'application/json', '{}')
  const res = fakeResponse()
  const pending = route.handler(req, res)
  emit()
  await pending
  assert.equal(res.status, 400)
  assert.equal(JSON.parse(res.body).code, 'invalid-body')
})

test('refuses a non-owner principal', async () => {
  const route = captureRoute({ admit: () => ({ peer: { principal: { kind: 'peer' } } }) })
  const { req } = request('POST', 'application/json', '{}')
  const res = fakeResponse()
  await route.handler(req, res)
  assert.equal(res.status, 403)
  assert.equal(JSON.parse(res.body).code, 'forbidden')
})

for (const failureAt of [null, 'append', 'flush', 'attach', 'archive', 'changed', 'active']) {
  test(`move preserves the original until the copy is durable: ${failureAt ?? 'success'}`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-move-test-'))
    try {
      const targetPath = join(root, 'target')
      await mkdir(targetPath)
      const calls = []
      let reads = 0
      const step = async (name) => {
        calls.push(name)
        if (failureAt === name) throw new Error(`failed ${name}`)
      }
      const target = { id: 'target', path: targetPath, sessionIds: [], attachSession: () => step('attach') }
      const route = captureRoute({
        admit: () => ({ peer: { principal: { kind: 'owner' } } }),
        waterfall: async () => failureAt === 'active' ? [{ kind: 'turn' }] : [],
        get: () => undefined,
        workspaceRegistry: {
          get: () => target, list: () => [], archivedSessionIds: [], pinnedSessionIds: [],
          archiveSession: () => step('archive'),
        },
        sessionQuery: { readSession: async () => ({
          session: { id: 'source', version: 0, cwd: root, createdAt: 1 },
          inheritedEventCount: 0,
          events: failureAt === 'changed' && reads++ > 0 ? [{ seq: 1 }, { seq: 2 }] : [{ seq: 1 }],
        }) },
        sessionPersistence: { create: async () => {
          await step('create')
          return { append: () => step('append'), flush: () => step('flush'), close: () => step('close') }
        } },
      })
      const { req, emit } = request('POST', 'application/json', JSON.stringify({ sessionId: 'source', workspaceId: 'target' }))
      const res = fakeResponse()
      const pending = route.handler(req, res)
      emit()
      await pending
      if (failureAt === null) {
        assert.equal(res.status, 200)
        assert.deepEqual(calls, ['create', 'append', 'flush', 'close', 'attach', 'archive'])
      } else {
        assert.notEqual(res.status, 200)
        if (failureAt !== 'archive') assert.ok(!calls.includes('archive'))
        if (failureAt === 'active') assert.deepEqual(calls, [])
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
}

test('planOrganization treats a symlinked workspace path and its target as one workspace', () => {
  const real = '/home/u/Developer/GitHub/Plugins/dsh-moodboard'
  const workspaces = [{ id: 'w1', title: 'dsh-moodboard', path: '/home/u/Developer/GitHub/dsh-moodboard', realPath: real }]
  const projects = [{ path: real, title: 'dsh-moodboard' }]
  const sessions = [
    { sessionId: 's1', title: 'Moodboard work', cwd: real, origin: null, archived: false, workspaceId: 'w1' },
  ]
  const plan = plugin.planOrganization({ home: '/home/u', sessions, workspaces, projects })
  assert.equal(plan.summary.create, 0, 'a folder that is already registered under another spelling is never a create target')
  assert.equal(plan.summary.targets, 0)
  assert.deepEqual(plan.stays.map((entry) => [entry.sessionId, entry.reason]), [['s1', 'already-grouped']])
})

test('planOrganization reuses the workspace registered under the symlink spelling', () => {
  const real = '/home/u/Developer/GitHub/Plugins/dsh-moodboard'
  const workspaces = [{ id: 'w1', title: 'dsh-moodboard', path: '/home/u/Developer/GitHub/dsh-moodboard', realPath: real }]
  const projects = [{ path: real, title: 'dsh-moodboard' }]
  const sessions = [
    { sessionId: 's1', title: 'Moodboard work', cwd: real, origin: null, archived: false, workspaceId: null },
  ]
  const plan = plugin.planOrganization({ home: '/home/u', sessions, workspaces, projects })
  assert.deepEqual(
    plan.targets.map((target) => [target.path, target.action, target.workspaceId]),
    [['/home/u/Developer/GitHub/dsh-moodboard', 'reuse', 'w1']],
    'the registered spelling is reused instead of creating a second workspace',
  )
})

test('applying a target for an already registered folder reuses it instead of creating a duplicate', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-move-symlink-'))
  try {
    const real = join(root, 'real')
    const link = join(root, 'link')
    await mkdir(real)
    await symlink(real, link)
    let createCalls = 0
    const existing = { id: 'w1', title: 'real', path: link, sessionIds: [], detachSession: async () => {} }
    const route = captureRoute({
      admit: () => ({ peer: { principal: { kind: 'owner' } } }),
      workspaceRegistry: {
        get: () => existing,
        list: () => [existing],
        archivedSessionIds: [],
        pinnedSessionIds: [],
        create: async (path) => { createCalls += 1; return { id: 'new', title: 'real', path, sessionIds: [] } },
      },
    })
    const organize = route.routes.find((candidate) => candidate.path === '/organize')
    const { req, emit } = request('POST', 'application/json', JSON.stringify({ mode: 'apply', targets: [{ path: link, sessionIds: [] }] }))
    const res = fakeResponse()
    const pending = organize.handler(req, res)
    emit()
    await pending
    assert.equal(res.status, 200)
    const body = JSON.parse(res.body)
    assert.equal(createCalls, 0, 'no second workspace is registered for the same folder')
    assert.equal(body.workspaces[0].workspaceId, 'w1')
    assert.equal(body.workspaces[0].created, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a workspace that adopts an already accounted session releases it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-move-adopt-'))
  try {
    const folder = join(root, 'fresh')
    await mkdir(folder)
    const detached = []
    const created = { id: 'new', title: 'fresh', path: folder, sessionIds: ['s1'], detachSession: async (sessionId) => { detached.push(sessionId) } }
    const owner = { id: 'w1', title: 'default-workspace', path: root, sessionIds: ['s1'], detachSession: async () => {} }
    const route = captureRoute({
      admit: () => ({ peer: { principal: { kind: 'owner' } } }),
      workspaceRegistry: {
        get: () => undefined,
        list: () => [owner],
        archivedSessionIds: [],
        pinnedSessionIds: [],
        create: async () => created,
      },
    })
    const organize = route.routes.find((candidate) => candidate.path === '/organize')
    const { req, emit } = request('POST', 'application/json', JSON.stringify({ mode: 'apply', targets: [{ path: folder, sessionIds: [] }] }))
    const res = fakeResponse()
    const pending = organize.handler(req, res)
    emit()
    await pending
    assert.equal(res.status, 200)
    assert.equal(JSON.parse(res.body).workspaces[0].created, true)
    assert.deepEqual(detached, ['s1'], 'the adopted session keeps its original single owner')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// --- permanent deletion -----------------------------------------------------

const SESSION_ID = 'session-00000000-0000-4000-8000-000000000001'
const OTHER_ID = 'session-00000000-0000-4000-8000-000000000002'

/** A workspace double that records membership changes. */
function fakeWorkspace({ id, path, sessionIds = [], calls, failDetach = false }) {
  const workspace = {
    id,
    path,
    sessionIds: [...sessionIds],
    async detachSession(sessionId) {
      calls.push(['detach', id, sessionId])
      if (failDetach) throw new Error('detach failed')
      workspace.sessionIds = workspace.sessionIds.filter((value) => value !== sessionId)
    },
    async attachSession(sessionId) {
      calls.push(['attach', id, sessionId])
      if (!workspace.sessionIds.includes(sessionId)) workspace.sessionIds = [sessionId, ...workspace.sessionIds]
    },
    async insertSessionBefore(sessionId, beforeSessionId) {
      calls.push(['insert', id, sessionId, beforeSessionId ?? null])
    },
  }
  return workspace
}

/** A host context double for direct deleteSession calls. */
function deleteContext({ snapshot, workspaces = [], archived = [], pinned = [], live = false, calls }) {
  const events = []
  let statCalls = 0
  const registry = {
    list: () => workspaces,
    archivedSessionIds: archived,
    pinnedSessionIds: pinned,
    async unarchiveSession(id) { calls.push(['unarchive', id]) },
    async archiveSession(id) { calls.push(['archive', id]) },
    async unpinSession(id) { calls.push(['unpin', id]) },
    async pinSession(id) { calls.push(['pin', id]) },
  }
  const ctx = {
    logger: { warn() {} },
    workspaceRegistry: registry,
    sessionPersistence: {
      async stat() {
        statCalls += 1
        return snapshot
      },
    },
    get(name) {
      if (name === 'sessions' && live) return { get: () => ({ id: SESSION_ID }) }
      return undefined
    },
    emit(event, id) { events.push([event, id]) },
  }
  return { ctx, events, registry, statCalls: () => statCalls }
}

/** Point DSH_HOME at a temporary directory for one test. */
async function withDshHome(run) {
  const previous = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), 'dsh-delete-home-'))
  process.env.DSH_HOME = home
  try {
    return await run(home)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await chmod(home, 0o700).catch(() => {})
    await rm(home, { recursive: true, force: true })
  }
}

/** Materialize the log layout the JSONL backend reports. */
async function makeSessionLog(root, sessionId) {
  const directory = join(root, sessionId)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'session.v4.jsonl.zstd'), 'log')
  return { directory, location: { kind: 'jsonl', path: join(directory, 'session.v4.jsonl.zstd') } }
}

/** The projection-cache row for one id under a temporary DSH home. */
function cachePath(home, sessionId) {
  return join(home, 'storages', 'session_projcache', 'sessions', sessionId + '.json')
}

test('deleteSession removes the log directory, cache row and membership', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-delete-ok-'))
  try {
    await withDshHome(async (home) => {
      const { directory, location } = await makeSessionLog(root, SESSION_ID)
      const cache = cachePath(home, SESSION_ID)
      await mkdir(dirname(cache), { recursive: true })
      await writeFile(cache, '{}')
      const calls = []
      const workspace = fakeWorkspace({ id: 'w1', path: root, sessionIds: [SESSION_ID, OTHER_ID], calls })
      const snapshot = { header: { id: SESSION_ID, origin: 'user' }, location }
      const { ctx, events } = deleteContext({ snapshot, workspaces: [workspace], archived: [SESSION_ID], calls })

      const result = await plugin.deleteSession(ctx, SESSION_ID)

      assert.deepEqual(calls, [['detach', 'w1', SESSION_ID], ['unarchive', SESSION_ID]])
      assert.equal(result.removedLog, true)
      assert.equal(result.cacheRemoved, true)
      assert.equal(result.logDirectory, directory)
      await assert.rejects(stat(directory), /ENOENT/)
      await assert.rejects(stat(cache), /ENOENT/)
      assert.deepEqual(events, [['api-session/removed', SESSION_ID]])
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('deleteSession restores a pinned conversation when the log cannot be removed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-delete-rollback-'))
  try {
    await withDshHome(async () => {
      const { directory, location } = await makeSessionLog(root, SESSION_ID)
      const calls = []
      const workspace = fakeWorkspace({ id: 'w1', path: root, sessionIds: [SESSION_ID], calls })
      const snapshot = { header: { id: SESSION_ID }, location }
      const { ctx } = deleteContext({ snapshot, workspaces: [workspace], pinned: [SESSION_ID], calls })

      // Removing the entry from its parent needs write permission on the root.
      await chmod(root, 0o500)
      try {
        await assert.rejects(
          plugin.deleteSession(ctx, SESSION_ID),
          (error) => error.code === 'delete-failed' && error.details?.restored === true,
        )
      } finally {
        await chmod(root, 0o700)
      }

      assert.deepEqual(calls, [
        ['detach', 'w1', SESSION_ID],
        ['unpin', SESSION_ID],
        ['attach', 'w1', SESSION_ID],
        ['insert', 'w1', SESSION_ID, null],
        ['pin', SESSION_ID],
      ])
      assert.equal((await stat(directory)).isDirectory(), true, 'the session directory survives a refused delete')
    })
  } finally {
    await chmod(root, 0o700).catch(() => {})
    await rm(root, { recursive: true, force: true })
  }
})

test('deleteSession aborts before removing anything when detaching fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-delete-detach-'))
  try {
    await withDshHome(async () => {
      const { directory, location } = await makeSessionLog(root, SESSION_ID)
      const calls = []
      const workspace = fakeWorkspace({ id: 'w1', path: root, sessionIds: [SESSION_ID], calls, failDetach: true })
      const { ctx } = deleteContext({ snapshot: { header: { id: SESSION_ID }, location }, workspaces: [workspace], calls })

      await assert.rejects(
        plugin.deleteSession(ctx, SESSION_ID),
        (error) => error.code === 'delete-failed' && error.details?.restored === true,
      )
      assert.deepEqual(calls, [
        ['detach', 'w1', SESSION_ID],
        ['attach', 'w1', SESSION_ID],
        ['insert', 'w1', SESSION_ID, null],
      ])
      assert.equal((await stat(directory)).isDirectory(), true)
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('deleteSession refuses a location that is not the conversation directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-delete-unsafe-'))
  try {
    await withDshHome(async () => {
      const calls = []
      const workspace = fakeWorkspace({ id: 'w1', path: root, sessionIds: [SESSION_ID], calls })
      const location = { kind: 'jsonl', path: join(root, 'shared', 'session.v4.jsonl.zstd') }
      const { ctx } = deleteContext({ snapshot: { header: { id: SESSION_ID }, location }, workspaces: [workspace], calls })

      await assert.rejects(plugin.deleteSession(ctx, SESSION_ID), (error) => error.code === 'delete-unsafe-path')
      assert.deepEqual(calls, [], 'nothing is detached before the path is validated')
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('deleteSession refuses a session with no materialized log', async () => {
  await withDshHome(async () => {
    const calls = []
    const workspace = fakeWorkspace({ id: 'w1', path: '/tmp', sessionIds: [SESSION_ID], calls })
    const { ctx } = deleteContext({ snapshot: { header: { id: SESSION_ID } }, workspaces: [workspace], calls })

    await assert.rejects(plugin.deleteSession(ctx, SESSION_ID), (error) => error.code === 'session-unmaterialized')
    assert.deepEqual(calls, [])
  })
})

test('deleteSession refuses a live conversation before touching the registry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-delete-live-'))
  try {
    await withDshHome(async () => {
      const { location } = await makeSessionLog(root, SESSION_ID)
      const calls = []
      const workspace = fakeWorkspace({ id: 'w1', path: root, sessionIds: [SESSION_ID], calls })
      const { ctx } = deleteContext({ snapshot: { header: { id: SESSION_ID }, location }, workspaces: [workspace], live: true, calls })

      await assert.rejects(plugin.deleteSession(ctx, SESSION_ID), (error) => error.code === 'session-live')
      assert.deepEqual(calls, [])
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('deleteSession rejects unknown, subagent and malformed ids', async () => {
  await withDshHome(async () => {
    const calls = []
    const missing = deleteContext({ snapshot: undefined, calls })
    await assert.rejects(plugin.deleteSession(missing.ctx, SESSION_ID), (error) => error.code === 'session-not-found')

    const subagent = deleteContext({ snapshot: { header: { id: SESSION_ID, origin: 'subagent' } }, calls })
    await assert.rejects(plugin.deleteSession(subagent.ctx, SESSION_ID), (error) => error.code === 'subagent-session')

    const malformed = deleteContext({ snapshot: undefined, calls })
    await assert.rejects(plugin.deleteSession(malformed.ctx, '../session'), (error) => error.code === 'invalid-session-id')
    assert.equal(malformed.statCalls(), 0, 'a malformed id is refused before any storage read')
  })
})

test('deleteSession cleans membership when the log directory is already gone', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-delete-missing-'))
  try {
    await withDshHome(async () => {
      const calls = []
      const workspace = fakeWorkspace({ id: 'w1', path: root, sessionIds: [SESSION_ID], calls })
      const location = { kind: 'jsonl', path: join(root, SESSION_ID, 'session.v4.jsonl.zstd') }
      const { ctx } = deleteContext({ snapshot: { header: { id: SESSION_ID }, location }, workspaces: [workspace], calls })

      const result = await plugin.deleteSession(ctx, SESSION_ID)
      assert.equal(result.missing, true)
      assert.equal(result.removedLog, true)
      assert.deepEqual(calls, [['detach', 'w1', SESSION_ID]])
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('sessionLogDirectory accepts only the session\'s own directory', () => {
  const path = join('/tmp', 'root', 'session-abc', 'session.v4.jsonl.zstd')
  assert.equal(plugin.sessionLogDirectory({ kind: 'jsonl', path }, 'session-abc'), join('/tmp', 'root', 'session-abc'))
  assert.equal(plugin.sessionLogDirectory({ kind: 'jsonl', path }, 'session-other'), undefined)
  assert.equal(plugin.sessionLogDirectory({ kind: 'jsonl', path: 'relative/session.v4.jsonl.zstd' }, 'session-abc'), undefined)
  assert.equal(plugin.sessionLogDirectory(undefined, 'session-abc'), undefined)
  assert.equal(plugin.sessionLogDirectory({ kind: 'jsonl', path: '/session-abc/x' }, 'session-abc'), undefined, 'a filesystem-root session directory is refused')
})

test('the delete endpoint rejects a malformed session id without touching storage', async () => {
  const calls = []
  const route = captureRoute({
    admit: () => ({ peer: { principal: { kind: 'owner' } } }),
    workspaceRegistry: { list: () => [], archivedSessionIds: [], pinnedSessionIds: [] },
    sessionPersistence: { stat: async () => { calls.push('stat'); return undefined } },
  })
  const remove = route.routes.find((candidate) => candidate.path === '/delete-session')
  const { req, emit } = request('POST', 'application/json', JSON.stringify({ sessionId: '../session' }))
  const res = fakeResponse()
  const pending = remove.handler(req, res)
  emit()
  await pending
  assert.equal(res.status, 400)
  assert.equal(JSON.parse(res.body).code, 'invalid-session-id')
  assert.deepEqual(calls, [])
})

// --- scoped organization ----------------------------------------------------

test('filterSessionsForScope keeps the workspace and ungrouped conversations below it', () => {
  const scope = { id: 'w1', path: '/home/u/project', realPath: '/home/u/project' }
  const sessions = [
    { sessionId: 'owned', workspaceId: 'w1', cwd: '/home/u/project' },
    { sessionId: 'other', workspaceId: 'w2', cwd: '/home/u/other' },
    { sessionId: 'inside', workspaceId: null, cwd: '/home/u/project/sub' },
    { sessionId: 'same', workspaceId: null, cwd: '/home/u/project' },
    { sessionId: 'outside', workspaceId: null, cwd: '/home/u/other' },
    { sessionId: 'no-folder', workspaceId: null, cwd: null },
  ]
  assert.deepEqual(
    plugin.filterSessionsForScope(sessions, scope).map((session) => session.sessionId),
    ['owned', 'inside', 'same'],
  )
  assert.equal(plugin.filterSessionsForScope(sessions, undefined), sessions)
})

test('the plan endpoint scopes to one workspace and leaves other workspaces alone', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-organize-scope-'))
  try {
    const other = join(root, 'other')
    const project = join(root, 'new-project')
    await mkdir(other)
    await mkdir(project)
    const scope = { id: 'w1', title: 'Scope', path: root, sessionIds: ['s1'] }
    const elsewhere = { id: 'w2', title: 'Elsewhere', path: other, sessionIds: ['s2'] }
    const route = captureRoute({
      admit: () => ({ peer: { principal: { kind: 'owner' } } }),
      workspaceRegistry: {
        list: () => [scope, elsewhere],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
      sessionQuery: {
        listSessions: async () => [
          { header: { id: 's1', cwd: root } },
          { header: { id: 's2', cwd: other } },
          { header: { id: 's3', cwd: project } },
        ],
      },
      get(name) {
        return name === 'sessionProjectionCache'
          ? { cachedSnapshot: () => ({ values: { title: '' } }) }
          : undefined
      },
    })
    const organize = route.routes.find((candidate) => candidate.path === '/organize')
    const { req, emit } = request('POST', 'application/json', JSON.stringify({ mode: 'plan', workspaceId: 'w1' }))
    const res = fakeResponse()
    const pending = organize.handler(req, res)
    emit()
    await pending
    assert.equal(res.status, 200)
    const plan = JSON.parse(res.body).plan
    assert.deepEqual(plan.scope, { workspaceId: 'w1', title: 'Scope', path: root })
    assert.equal(plan.summary.considered, 2, 'the other workspace conversation is excluded')
    assert.equal(plan.targets.length, 1)
    assert.equal(plan.targets[0].path, await realpath(project))
    assert.deepEqual(plan.targets[0].sessions.map((session) => [session.sessionId, session.mode]), [['s3', 'attach']])
    assert.equal(plan.stays.some((session) => session.sessionId === 's2'), false, 's2 is not in this plan')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the plan endpoint refuses an unknown workspace id', async () => {
  const route = captureRoute({
    admit: () => ({ peer: { principal: { kind: 'owner' } } }),
    workspaceRegistry: { list: () => [], archivedSessionIds: [], pinnedSessionIds: [] },
  })
  const organize = route.routes.find((candidate) => candidate.path === '/organize')
  const { req, emit } = request('POST', 'application/json', JSON.stringify({ mode: 'plan', workspaceId: 'missing' }))
  const res = fakeResponse()
  const pending = organize.handler(req, res)
  emit()
  await pending
  assert.equal(res.status, 404)
  assert.equal(JSON.parse(res.body).code, 'workspace-not-found')
})
