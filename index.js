/**
 * Host half of move-to-workspace.
 *
 * A conversation's Workspace is fixed by the directory it started in: the
 * registry validates `SessionHeader.cwd` against the Workspace path at attach
 * time, and persisted session logs are append-only. So this plugin realises a
 * move as a **relocate**: it copies the complete event log into a brand-new
 * Session whose header points at the target Workspace, attaches that Session
 * where it belongs, archives the original, and restores the original's pinned
 * state on the copy. The browser half adds the sidebar action; this half owns
 * the operation and the one same-origin endpoint it calls.
 *
 * Two endpoints:
 * - `POST /move-to-workspace` — `{ sessionId, workspaceId }` → the moved Session.
 * - `POST /organize` — `{ mode: 'plan' }` previews a bulk organization, and
 *   `{ mode: 'apply', targets }` applies the selected workspace groups.
 * - `POST /delete-session` — `{ sessionId }` permanently removes one closed
 *   conversation's stored log, after the Client confirms destruction.
 */

import { randomUUID } from 'node:crypto'
import { lstat, readdir, realpath, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse, sep } from 'node:path'

export const name = 'move-to-workspace'

export const inject = ['connection', 'webServer', 'workspaceRegistry', 'sessionPersistence', 'sessionQuery']

/** Same-origin endpoint the Client half posts to. */
const ENDPOINT = '/move-to-workspace'

/** One move request carries two identifiers. */
const MAX_BODY_BYTES = 8 * 1024

/** Same-origin endpoint that previews and applies bulk organization. */
const ORGANIZE_ENDPOINT = '/organize'

/** Organization plans may carry many session identities. */
const MAX_ORGANIZE_BODY_BYTES = 64 * 1024

/** Same-origin endpoint that permanently deletes one stored conversation. */
const DELETE_SESSION_ENDPOINT = '/delete-session'

/** DSH Session ids are one path segment; this also keeps them safe as filenames. */
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/

/**
 * Sessions with a move or delete already running in this process. Both mutate
 * the stored log and the workspace accounting, so overlapping requests for one
 * Session must fail instead of racing each other.
 */
const mutationsInFlight = new Set()

/** Stored plan for a failing request; `status` travels on the wire. */
class MoveError extends Error {
  /**
   * @param {number} status - HTTP status the endpoint answers with.
   * @param {string} code - stable machine code the Client localizes.
   * @param {string} message - developer-facing explanation.
   * @param {Record<string, unknown>} [details] - extra JSON-safe fields.
   */
  constructor(status, code, message, details = {}) {
    super(message)
    this.name = 'MoveError'
    this.status = status
    this.code = code
    this.details = details
  }
}

/**
 * Register the endpoint. The operation itself runs inside the request so a
 * failure always has a response to name it.
 * @param ctx - context exposing the web server, connection, and session services.
 */
export function apply(ctx) {
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: ENDPOINT,
      handler: (request, response) => serveMove(ctx, request, response),
    }),
  )
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: ORGANIZE_ENDPOINT,
      handler: (request, response) => serveOrganize(ctx, request, response),
    }),
  )
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: DELETE_SESSION_ENDPOINT,
      handler: (request, response) => serveDeleteSession(ctx, request, response),
    }),
  )
}

/**
 * Answer one move request: admit the caller, validate the body, then move.
 * @param ctx - host context.
 * @param request - incoming HTTP request.
 * @param response - outgoing HTTP response.
 */
async function serveMove(ctx, request, response) {
  try {
    if (request.method !== 'POST') {
      respond(response, 405, failure('method-not-allowed', 'Move requests must use POST.'))
      return
    }
    if (!admitOwnerJson(ctx, request, response)) return
    let body
    try {
      body = await readJsonBody(request)
    } catch {
      respond(response, 400, failure('invalid-body', 'The request body is not valid JSON.'))
      return
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      respond(response, 400, failure('invalid-body', 'The request body must be a JSON object.'))
      return
    }
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : ''
    if (sessionId === '' || workspaceId === '') {
      respond(response, 400, failure('invalid-body', 'Both sessionId and workspaceId are required.'))
      return
    }

    const result = await moveSession(ctx, sessionId, workspaceId)
    respond(response, 200, { ok: true, ...result })
  } catch (error) {
    if (error instanceof MoveError) {
      respond(response, error.status, failure(error.code, error.message, error.details))
      return
    }
    ctx.logger.warn(`move-to-workspace: unexpected failure: ${describeError(error)}`)
    respond(response, 500, failure('move-failed', 'Moving the conversation failed unexpectedly.'))
  }
}

/**
 * Relocate one conversation into another Workspace.
 *
 * Reject running work before copying. Archive the original only after the
 * copy is durable and attached; failed transfers leave the original visible.
 *
 * @param ctx - host context.
 * @param sessionId - Session to move.
 * @param workspaceId - target Workspace identity.
 * @returns `{ sessionId, workspaceId, copied }` where `copied` is false when
 *   the Session could simply be attached because its directory is the
 *   target's directory.
 */
async function moveSession(ctx, sessionId, workspaceId) {
  if (mutationsInFlight.has(sessionId)) {
    throw new MoveError(409, 'session-busy', 'Another move or delete is already running for this conversation.')
  }
  mutationsInFlight.add(sessionId)
  try {
    return await moveSessionLocked(ctx, sessionId, workspaceId)
  } finally {
    mutationsInFlight.delete(sessionId)
  }
}

/**
 * The move operation proper; the caller owns the in-flight reservation.
 * @param ctx - host context.
 * @param sessionId - Session to move.
 * @param workspaceId - target Workspace identity.
 * @returns the moved identity.
 */
async function moveSessionLocked(ctx, sessionId, workspaceId) {
  const registry = ctx.workspaceRegistry
  const target = registry.get(workspaceId)
  if (target === undefined) {
    throw new MoveError(404, 'workspace-not-found', `Workspace "${workspaceId}" does not exist.`)
  }
  if (registry.archivedSessionIds.includes(sessionId)) {
    throw new MoveError(409, 'already-archived', 'This conversation is archived. Restore it before moving it.')
  }

  let snapshot
  try {
    snapshot = await ctx.sessionQuery.readSession(sessionId)
  } catch (error) {
    if (isErrorCode(error, 'SESSION_QUERY_SESSION_NOT_FOUND')) {
      throw new MoveError(404, 'session-not-found', `Conversation "${sessionId}" does not exist.`)
    }
    throw error
  }

  const source = snapshot.session
  if (source.origin === 'subagent') {
    throw new MoveError(400, 'subagent-session', 'A subagent conversation cannot be moved.')
  }
  if (snapshot.events.length === 0) {
    throw new MoveError(409, 'blank-session', 'This conversation has no history yet. Start a new conversation in the target workspace instead.')
  }
  if (typeof source.cwd !== 'string' || source.cwd === '') {
    throw new MoveError(400, 'no-origin', 'This conversation records no starting directory, so it cannot be placed in a workspace.')
  }

  const targetInfo = await stat(target.path).catch(() => undefined)
  if (targetInfo === undefined || !targetInfo.isDirectory()) {
    throw new MoveError(409, 'workspace-missing', `The target workspace directory "${target.path}" is not available.`)
  }

  const accounted = registry.list().find((workspace) => workspace.sessionIds.includes(sessionId))
  if (accounted !== undefined && accounted.id === target.id) {
    throw new MoveError(409, 'same-workspace', 'This conversation is already in that workspace.')
  }

  const sourcePath = await realpath(source.cwd).catch(() => undefined)
  if (sourcePath === target.path) {
    // The conversation already ran in the target directory: attaching the same
    // Session is exact, so no copy and no new identity are needed.
    if (accounted !== undefined) {
      throw new MoveError(409, 'same-workspace', 'This conversation already belongs to that workspace.')
    }
    try {
      await target.attachSession(sessionId)
    } catch (error) {
      throw new MoveError(409, 'move-failed', `The conversation could not be attached to that workspace: ${describeError(error)}`)
    }
    return { sessionId, workspaceId: target.id, copied: false }
  }

  const pinned = registry.pinnedSessionIds.includes(sessionId)
  const activity = await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
  if (activity.length > 0) {
    throw new MoveError(409, 'session-active', 'The conversation still has running work.', {
      activity: sanitizeActivity(activity),
    })
  }

  let copy
  try {
    copy = await copySession(ctx, snapshot, target)
    await target.attachSession(copy.sessionId)
    const current = await ctx.sessionQuery.readSession(sessionId)
    if (current.events.length !== snapshot.events.length || current.events.at(-1)?.seq !== snapshot.events.at(-1)?.seq) {
      throw new MoveError(409, 'source-changed', 'The original changed during the copy and was not archived.', { sessionId: copy.sessionId })
    }
    await registry.archiveSession(sessionId)
    if (pinned) {
      try {
        await registry.pinSession(copy.sessionId)
      } catch (error) {
        ctx.logger.warn(`move-to-workspace: could not restore the pin on "${copy.sessionId}": ${describeError(error)}`)
      }
    }
    announceSession(ctx, copy)
    return { sessionId: copy.sessionId, workspaceId: target.id, copied: true }
  } catch (error) {
    if (copy !== undefined) announceSession(ctx, copy)
    if (isErrorName(error, 'WorkspaceActiveSessionError')) {
      throw new MoveError(409, 'session-active', 'The conversation still has running work.', {
        activity: sanitizeActivity(error.activity),
        ...(copy === undefined ? {} : { sessionId: copy.sessionId }),
      })
    }
    if (error instanceof MoveError) throw error
    const suffix = copy === undefined ? '' : ` The copied conversation is "${copy.sessionId}".`
    throw new MoveError(500, 'move-failed', `The conversation could not be copied into that workspace: ${describeError(error)}.${suffix}`, {
      ...(copy === undefined ? {} : { sessionId: copy.sessionId }),
    })
  }
}

/**
 * Rewrite the copy's self-referencing delivery markers. The DeepSeek session-log
 * plugin records `session-log-deepseek/delivery-accepted` events whose
 * `sessionId` names the Session that produced them; the Session format
 * validator rejects a current-generation marker that names another Session. A
 * faithful event copy would keep the source id, so the moved log would load as
 * corrupt. Every other field, and every occurrence of the id inside message
 * content, stays untouched as historical fact.
 *
 * @param events - complete source event log.
 * @param sourceSessionId - Session that produced the log.
 * @param targetSessionId - Session the copy belongs to.
 * @returns the events with only the source's delivery markers retargeted.
 */
export function rewriteSessionReferences(events, sourceSessionId, targetSessionId) {
  return events.map((event) => {
    if (event.type !== 'session-log-deepseek/delivery-accepted') return event
    if (event.data?.sessionId !== sourceSessionId) return event
    return { ...event, data: { ...event.data, sessionId: targetSessionId } }
  })
}

/**
 * Copy one exact logical Session log into a new Session bound to the target
 * Workspace directory, then rebuild its projection checkpoint so the new row
 * carries the copied title before it is first opened.
 *
 * @param ctx - host context.
 * @param snapshot - complete source header and log.
 * @param target - target Workspace entity.
 * @returns the created identity, its header, its events, and its projections.
 */
async function copySession(ctx, snapshot, target) {
  const source = snapshot.session
  const sessionId = `session-${randomUUID()}`
  const header = {
    version: source.version,
    id: sessionId,
    createdAt: Date.now(),
    cwd: target.path,
    ...(source.parentSession === undefined ? {} : { parentSession: source.parentSession }),
    isSeeded: source.isSeeded,
    ...(source.origin === undefined ? {} : { origin: source.origin }),
    ...(source.delegationDepth === undefined ? {} : { delegationDepth: source.delegationDepth }),
    ...(source.agentPreset === undefined ? {} : { agentPreset: source.agentPreset }),
  }
  const events = rewriteSessionReferences(snapshot.events, String(source.id), sessionId)
  const inheritedEventCount = snapshot.inheritedEventCount

  const handle = await ctx.sessionPersistence.create(header, { inheritedEventCount })
  try {
    if (events.length > 0) await handle.append(events)
    await handle.flush()
  } finally {
    try {
      await handle.close()
    } catch (error) {
      ctx.logger.warn(`move-to-workspace: closing the copied log "${sessionId}" failed: ${describeError(error)}`)
    }
  }

  let projections
  const cache = ctx.get('sessionProjectionCache')
  if (cache !== undefined) {
    try {
      projections = cache.coldSnapshot?.(header, inheritedEventCount, events)
    } catch (error) {
      ctx.logger.warn(`move-to-workspace: projection checkpoint for "${sessionId}" failed: ${describeError(error)}`)
    }
  }
  return { sessionId, header, events, projections }
}

/**
 * Announce the new Session to the connected Clients. A Session created through
 * persistence alone does not pass the Agent factory, so the session
 * controller's own `session/created` announcement never fires; the list row
 * would otherwise wait for the first open.
 *
 * @param ctx - host context.
 * @param copy - the copied Session.
 */
function announceSession(ctx, copy) {
  try {
    const last = copy.events.at(-1)
    const lastPromptAt = copy.projections?.values?.sessionListMetadata?.lastPromptAt ?? 0
    ctx.emit('api-session/added', {
      sessionId: copy.sessionId,
      updatedAt: Math.max(copy.header.createdAt, Number(lastPromptAt) || 0, last?.time ?? 0),
      agentAvailable: false,
      formatStatus: 'current',
      running: false,
      blank: false,
      cwd: copy.header.cwd,
      ...(copy.header.parentSession === undefined ? {} : { parentSessionId: copy.header.parentSession }),
      ...(copy.header.origin === undefined ? {} : { origin: copy.header.origin }),
      ...(copy.projections === undefined
        ? {}
        : {
            projections: {
              kind: 'cached',
              asOfSeq: copy.projections.asOfSeq,
              values: copy.projections.values,
            },
          }),
    })
  } catch (error) {
    ctx.logger.warn(`move-to-workspace: could not announce the moved Session: ${describeError(error)}`)
  }
}

/**
 * Keep only the JSON-safe report of what still runs, so the Client can name it.
 * @param activity - registry activity entries.
 * @returns sanitized entries.
 */
function sanitizeActivity(activity) {
  if (!Array.isArray(activity)) return []
  return activity.map((entry) => ({
    kind: typeof entry?.kind === 'string' ? entry.kind : 'activity',
    items: Array.isArray(entry?.items)
      ? entry.items.slice(0, 20).map((item) => ({
          id: typeof item?.id === 'string' ? item.id : '',
          ...(typeof item?.label === 'string' && item.label !== '' ? { label: item.label } : {}),
        }))
      : [],
  }))
}

/**
 * Admit one owner-scoped JSON request, answering the refusal itself.
 * @param ctx - host context.
 * @param request - incoming HTTP request.
 * @param response - outgoing HTTP response.
 * @returns whether the caller may continue.
 */
function admitOwnerJson(ctx, request, response) {
  const admission = ctx.connection.admit(request)
  if ('rejection' in admission) {
    const status = admission.rejection
    respond(response, status, failure(status === 401 ? 'unauthorized' : 'forbidden', status === 401 ? 'This browser is not signed in.' : 'This caller may not change conversations.'))
    return false
  }
  if (admission.peer.principal.kind !== 'owner') {
    respond(response, 403, failure('forbidden', 'Only the owner may change conversations.'))
    return false
  }
  const contentType = String(request.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase()
  if (contentType !== 'application/json') {
    respond(response, 415, failure('unsupported-media-type', 'Requests must be JSON.'))
    return false
  }
  return true
}

/**
 * Answer one organize request. `plan` computes the preview; `apply` creates or
 * reuses the selected workspace groups and moves their conversations.
 * @param ctx - host context.
 * @param request - incoming HTTP request.
 * @param response - outgoing HTTP response.
 */
async function serveOrganize(ctx, request, response) {
  try {
    if (request.method !== 'POST') {
      respond(response, 405, failure('method-not-allowed', 'Organize requests must use POST.'))
      return
    }
    if (!admitOwnerJson(ctx, request, response)) return
    let body
    try {
      body = await readJsonBody(request, MAX_ORGANIZE_BODY_BYTES)
    } catch {
      respond(response, 400, failure('invalid-body', 'The request body is not valid JSON.'))
      return
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      respond(response, 400, failure('invalid-body', 'The request body must be a JSON object.'))
      return
    }
    let workspaceId
    if (body.workspaceId !== undefined) {
      if (typeof body.workspaceId !== 'string' || body.workspaceId === '') {
        respond(response, 400, failure('invalid-body', 'workspaceId must be a non-empty string.'))
        return
      }
      workspaceId = body.workspaceId
    }
    if (body.mode === 'plan') {
      const plan = await planFromHost(ctx, workspaceId)
      respond(response, 200, { ok: true, plan })
      return
    }
    if (body.mode !== 'apply' || !Array.isArray(body.targets)) {
      respond(response, 400, failure('invalid-body', 'Use mode "plan" or mode "apply" with a targets array.'))
      return
    }
    const result = await applyOrganization(ctx, body.targets)
    respond(response, 200, { ok: true, ...result })
  } catch (error) {
    if (error instanceof MoveError) {
      respond(response, error.status, failure(error.code, error.message, error.details))
      return
    }
    ctx.logger.warn('move-to-workspace: organize failed unexpectedly: ' + describeError(error))
    respond(response, 500, failure('organize-failed', 'Organizing conversations failed unexpectedly.'))
  }
}

/**
 * Gather the live facts the planner needs and build a preview.
 * @param ctx - host context.
 * @returns the organization plan.
 */
async function planFromHost(ctx, workspaceId) {
  const home = homedir()
  const registry = ctx.workspaceRegistry
  const workspaces = await Promise.all(
    registry.list().map(async (workspace) => ({
      id: String(workspace.id),
      title: workspace.title,
      path: workspace.path,
      realPath: await realpath(workspace.path).catch(() => workspace.path),
      sessionIds: workspace.sessionIds.map(String),
    })),
  )
  const scope = workspaceId === undefined ? undefined : workspaces.find((workspace) => workspace.id === workspaceId)
  if (workspaceId !== undefined && scope === undefined) {
    throw new MoveError(404, 'workspace-not-found', 'That workspace no longer exists.')
  }
  const cache = ctx.get('sessionProjectionCache')
  const accounted = new Map()
  for (const workspace of workspaces) for (const sessionId of workspace.sessionIds) accounted.set(sessionId, workspace)
  const records = await ctx.sessionQuery.listSessions()
  const sessions = []
  for (const record of records) {
    const header = record.header
    const sessionId = String(header.id)
    const cwd = typeof header.cwd === 'string' ? await realpath(header.cwd).catch(() => header.cwd) : undefined
    let title = ''
    if (cache !== undefined) {
      try {
        title = String(cache.cachedSnapshot?.(header)?.values?.title ?? '')
      } catch {
        title = ''
      }
    }
    const workspace = accounted.get(sessionId)
    sessions.push({
      sessionId,
      title,
      cwd,
      origin: header.origin ?? null,
      archived: registry.archivedSessionIds.includes(sessionId),
      workspaceId: workspace === undefined ? null : String(workspace.id),
    })
  }
  const projects = await discoverProjects(workspaces, home)
  return {
    ...planOrganization({ home, sessions: filterSessionsForScope(sessions, scope), workspaces, projects }),
    ...(scope === undefined
      ? {}
      : { scope: { workspaceId: scope.id, title: scope.title, path: scope.path } }),
    generatedAt: new Date().toISOString(),
  }
}

/**
 * Restrict a plan to one Workspace: conversations accounted to it, plus
 * ungrouped conversations whose recorded directory is inside its folder.
 * @param sessions - every current conversation row.
 * @param scope - the Workspace to plan for, or undefined for the global plan.
 * @returns the conversations this plan may consider.
 */
export function filterSessionsForScope(sessions, scope) {
  if (scope === undefined) return sessions
  const scopePath = canonicalPathOf(scope)
  return sessions.filter((session) => {
    if (session.workspaceId !== null && session.workspaceId !== undefined) return session.workspaceId === scope.id
    if (typeof session.cwd !== 'string' || session.cwd === '') return false
    return isPathWithin(scopePath, session.cwd)
  })
}

/**
 * Whether a path is a parent of, or equal to, another canonical path.
 * @param parent - candidate parent directory.
 * @param child - path to test.
 * @returns whether the child path is inside the parent.
 */
export function isPathWithin(parent, child) {
  if (parent === child) return true
  const normalized = parent.endsWith(sep) ? parent : parent + sep
  return child.startsWith(normalized)
}

/**
 * Discover candidate project folders: project directories under the user's
 * GitHub folder and under every catch-all workspace (a workspace that contains
 * other registered workspaces, such as the default workspace).
 * @param workspaces - registered workspace rows.
 * @param home - user home directory.
 * @returns project candidates with display titles.
 */
/**
 * Canonical folder identity for a workspace row or a project candidate. The
 * registry keys workspaces by the path string they were registered under, so a
 * symlinked spelling and its target are the same folder but different rows.
 * Every identity comparison here runs on the resolved path.
 * @param entry - workspace row or candidate with `path` and optional `realPath`.
 * @returns the resolved path when known, otherwise the registered path.
 */
const canonicalPathOf = (entry) => (typeof entry.realPath === 'string' && entry.realPath !== '' ? entry.realPath : entry.path)

async function discoverProjects(workspaces, home) {
  const catchAll = workspaces
    .filter((workspace) => workspaces.some((other) => other.id !== workspace.id && isPathWithin(canonicalPathOf(workspace), canonicalPathOf(other))))
    .map(canonicalPathOf)
  const roots = new Set([join(home, 'Developer', 'GitHub'), ...catchAll])
  const projects = []
  const seen = new Set()
  for (const root of roots) {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
    for (const entry of entries.slice(0, 300)) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue
      const candidate = await realpath(join(root, entry.name)).catch(() => undefined)
      if (candidate === undefined || seen.has(candidate)) continue
      seen.add(candidate)
      projects.push({ path: candidate, title: entry.name })
    }
  }
  return projects
}

/** Words that carry no project identity. */
const PROJECT_STOPWORDS = new Set(['the', 'and', 'for', 'to', 'of', 'a', 'an', 'in', 'on', 'with', 'my', 'our', 'is', 'it', 'this', 'that'])
/** Directories that are containers, not projects. */
const GENERIC_DIRECTORIES = new Set(['/', '/tmp', '/private/tmp'])

/** Normalize a word for loose project-name matching. */
function normalizeProjectToken(token) {
  const lower = token.toLowerCase()
  if (lower.endsWith('ies') && lower.length > 4) return lower.slice(0, -3) + 'y'
  if (lower.endsWith('s') && lower.length > 4) return lower.slice(0, -1)
  return lower
}

/**
 * Distinct normalized words of a conversation title or folder name.
 * @param text - title or name.
 * @returns normalized word set.
 */
export function tokenizeProjectText(text) {
  const tokens = new Set()
  for (const raw of String(text ?? '').toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 3 || PROJECT_STOPWORDS.has(raw)) continue
    tokens.add(normalizeProjectToken(raw))
  }
  return tokens
}

/** Whether a directory is a generic container rather than a project. */
function isGenericDirectory(directory, home) {
  return directory === home || GENERIC_DIRECTORIES.has(directory)
}

/** Last path segment of a directory. */
function titleFromPath(targetPath) {
  return basename(String(targetPath)) || String(targetPath)
}

/**
 * Score one project candidate against a conversation title.
 * @param title - conversation title.
 * @param candidate - project path and display title.
 * @returns number of shared words, plus a bonus for the exact folder name.
 */
function projectScore(title, candidate) {
  const textTokens = tokenizeProjectText(title)
  if (textTokens.size === 0) return 0
  const nameText = (titleFromPath(candidate.path) + ' ' + String(candidate.title ?? '')).toLowerCase()
  let score = 0
  for (const token of tokenizeProjectText(nameText)) if (textTokens.has(token)) score += 1
  const normalizedName = nameText.replace(/[^a-z0-9]+/g, ' ').trim()
  const normalizedTitle = String(title).toLowerCase().replace(/[^a-z0-9]+/g, ' ')
  if (normalizedName !== '' && normalizedTitle.includes(normalizedName)) score += 3
  return score
}

/**
 * Best unambiguous project for one conversation title.
 * @param title - conversation title.
 * @param candidates - project candidates.
 * @param excludedPaths - project paths that are not valid targets for this session.
 * @returns the winning candidate, or undefined for no match and for ties.
 */
function bestProjectMatch(title, candidates, excludedPaths) {
  const scored = candidates
    .filter((candidate) => !excludedPaths.has(canonicalPathOf(candidate)))
    .map((candidate) => ({ candidate, score: projectScore(title, candidate) }))
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score)
  if (scored.length === 0) return undefined
  const top = scored.filter((entry) => entry.score === scored[0].score)
  return new Set(top.map((entry) => entry.candidate.path)).size === 1 ? scored[0].candidate : undefined
}

/**
 * Build the organization preview. Pure: the caller supplies sessions, existing
 * workspaces, and discovered project folders, so every rule is testable.
 * @param input - home directory, sessions, workspaces, and project candidates.
 * @returns workspace groups to create/reuse, sessions that stay put, and counts.
 */
export function planOrganization(input) {
  const home = input.home
  const sessions = input.sessions
  const workspaces = input.workspaces
  const workspaceById = new Map(workspaces.map((workspace) => [workspace.id, workspace]))
  const workspaceByPath = new Map(workspaces.map((workspace) => [canonicalPathOf(workspace), workspace]))
  const catchAllPaths = new Set(
    workspaces
      .filter((workspace) => workspaces.some((other) => other.id !== workspace.id && isPathWithin(canonicalPathOf(workspace), canonicalPathOf(other))))
      .map(canonicalPathOf),
  )
  const candidates = []
  const seenCandidates = new Set()
  for (const candidate of [...input.projects, ...workspaces]) {
    if (typeof candidate.path !== 'string') continue
    const canonical = canonicalPathOf(candidate)
    if (seenCandidates.has(canonical)) continue
    if (catchAllPaths.has(canonical) || isGenericDirectory(canonical, home)) continue
    seenCandidates.add(canonical)
    candidates.push({ path: candidate.path, realPath: canonical, title: String(candidate.title ?? titleFromPath(candidate.path)) })
  }
  const groups = new Map()
  const stays = []
  const addSession = (target, session, mode) => {
    const canonical = canonicalPathOf(target)
    const existing = workspaceByPath.get(canonical)
    const group = groups.get(canonical) ?? {
      path: existing === undefined ? target.path : existing.path,
      realPath: canonical,
      title: existing === undefined ? (target.title ?? titleFromPath(target.path)) : existing.title,
      workspaceId: existing === undefined ? null : String(existing.id),
      action: existing === undefined ? 'create' : 'reuse',
      sessions: [],
    }
    group.sessions.push({
      sessionId: session.sessionId,
      title: session.title ?? '',
      cwd: session.cwd ?? null,
      mode,
      currentWorkspace: session.workspaceId === null || session.workspaceId === undefined
        ? null
        : { id: session.workspaceId, title: workspaceById.get(session.workspaceId)?.title ?? null },
    })
    groups.set(canonical, group)
  }
  const eligible = sessions.filter((session) => session.archived !== true && session.origin !== 'subagent')
  for (const session of eligible) {
    if (typeof session.cwd !== 'string' || session.cwd === '') {
      stays.push({ sessionId: session.sessionId, title: session.title ?? '', reason: 'no-folder' })
      continue
    }
    const cwd = session.cwd
    const current = session.workspaceId === null || session.workspaceId === undefined ? undefined : workspaceById.get(session.workspaceId)
    if (current !== undefined && canonicalPathOf(current) === cwd) {
      if (!catchAllPaths.has(canonicalPathOf(current))) {
        stays.push({ sessionId: session.sessionId, title: session.title ?? '', reason: 'already-grouped', workspace: current.title })
        continue
      }
      const match = bestProjectMatch(session.title ?? '', candidates, new Set([cwd, ...catchAllPaths]))
      if (match === undefined) {
        stays.push({ sessionId: session.sessionId, title: session.title ?? '', reason: 'no-project-match', workspace: current.title })
        continue
      }
      addSession(match, session, 'move')
      continue
    }
    if (!isGenericDirectory(cwd, home)) {
      const target = workspaceByPath.get(cwd)
      if (target !== undefined && String(target.id) === String(session.workspaceId ?? '')) {
        stays.push({ sessionId: session.sessionId, title: session.title ?? '', reason: 'already-grouped', workspace: target.title })
        continue
      }
      addSession(target ?? { path: cwd, realPath: cwd, title: titleFromPath(cwd) }, session, 'attach')
      continue
    }
    const match = bestProjectMatch(session.title ?? '', candidates, new Set(catchAllPaths))
    if (match === undefined) {
      stays.push({ sessionId: session.sessionId, title: session.title ?? '', reason: 'generic-folder' })
      continue
    }
    addSession(match, session, 'move')
  }
  const targets = [...groups.values()]
    .map((group) => ({ ...group, sessions: group.sessions.sort((left, right) => String(left.title).localeCompare(String(right.title))) }))
    .sort((left, right) => {
      if (left.action !== right.action) return left.action === 'create' ? -1 : 1
      return right.sessions.length - left.sessions.length || left.title.localeCompare(right.title)
    })
  const moves = targets.reduce((sum, group) => sum + group.sessions.length, 0)
  return {
    targets,
    stays,
    summary: {
      considered: eligible.length,
      moves,
      targets: targets.length,
      create: targets.filter((group) => group.action === 'create').length,
      reuse: targets.filter((group) => group.action === 'reuse').length,
      stays: stays.length,
    },
  }
}

/**
 * Find the registered workspace that already owns a folder, comparing canonical
 * paths so a symlinked registration and its target count as the same workspace.
 * @param registry - workspace registry.
 * @param canonical - resolved folder path.
 * @returns the matching workspace, or undefined when the folder is unregistered.
 */
async function findWorkspaceForFolder(registry, canonical) {
  for (const workspace of registry.list()) {
    if (typeof workspace.path !== 'string' || workspace.path === '') continue
    const realPath = await realpath(workspace.path).catch(() => workspace.path)
    if (realPath === canonical) return workspace
  }
  return undefined
}

/**
 * Release the accounting a freshly registered workspace adopted on its own.
 * A folder registered under a second spelling adopts the Sessions stored below
 * it, so they would be accounted by two workspaces at once. Detaching keeps the
 * original owner, which is the registration the user already had.
 * @param ctx - host context.
 * @param registry - workspace registry.
 * @param workspace - the workspace created by this request.
 * @returns the Session ids that were released.
 */
async function dropDoubleAccountedSessions(ctx, registry, workspace) {
  const detached = new Set()
  const sessionIds = Array.isArray(workspace.sessionIds) ? [...workspace.sessionIds] : []
  if (sessionIds.length === 0) return detached
  const owners = new Map()
  for (const other of registry.list()) {
    if (String(other.id) === String(workspace.id)) continue
    for (const sessionId of other.sessionIds ?? []) if (!owners.has(String(sessionId))) owners.set(String(sessionId), String(other.id))
  }
  for (const sessionId of sessionIds) {
    if (!owners.has(String(sessionId))) continue
    try {
      await workspace.detachSession(sessionId)
      detached.add(sessionId)
      ctx.logger.warn('move-to-workspace: released "' + sessionId + '" from the new workspace because "' + owners.get(String(sessionId)) + '" already accounts for it')
    } catch (error) {
      ctx.logger.warn('move-to-workspace: could not release "' + sessionId + '": ' + describeError(error))
    }
  }
  return detached
}

/**
 * Apply the selected workspace groups: register each folder, then move every
 * selected conversation with the same archive-copy-attach operation as the
 * single-conversation endpoint. Failures stay isolated per conversation.
 * @param ctx - host context.
 * @param targets - selected `{ path, sessionIds }` groups.
 * @returns per-workspace and per-session results.
 */
async function applyOrganization(ctx, targets) {
  const registry = ctx.workspaceRegistry
  const workingDirectoryResults = []
  const sessionResults = []
  for (const target of targets) {
    if (target === null || typeof target !== 'object' || typeof target.path !== 'string' || !Array.isArray(target.sessionIds)) {
      workingDirectoryResults.push({ path: null, ok: false, error: 'invalid-target' })
      continue
    }
    const canonical = await realpath(target.path).catch(() => undefined)
    if (canonical === undefined) {
      workingDirectoryResults.push({ path: target.path, ok: false, error: 'missing-folder' })
      continue
    }
    const info = await stat(canonical).catch(() => undefined)
    if (info === undefined || !info.isDirectory()) {
      workingDirectoryResults.push({ path: target.path, ok: false, error: 'not-a-directory' })
      continue
    }
    // Reuse the workspace that already owns this folder under any spelling of
    // its path. Registering a second one for the same folder gives the folder's
    // Sessions two owners, which the registry rejects on the next load.
    let workspace
    let created = false
    try {
      workspace = await findWorkspaceForFolder(registry, canonical)
      if (workspace === undefined) {
        workspace = await registry.create(canonical)
        created = true
      }
    } catch (error) {
      workingDirectoryResults.push({ path: canonical, ok: false, error: describeError(error) })
      continue
    }
    workingDirectoryResults.push({ path: canonical, ok: true, workspaceId: String(workspace.id), title: workspace.title, created })
    const detached = created ? await dropDoubleAccountedSessions(ctx, registry, workspace) : new Set()
    for (const sessionId of target.sessionIds) {
      if (typeof sessionId !== 'string' || sessionId === '') continue
      if (workspace.sessionIds.includes(sessionId) && !detached.has(sessionId)) {
        sessionResults.push({ workspaceId: String(workspace.id), sessionId, ok: true, alreadyInPlace: true })
        continue
      }
      try {
        const result = await moveSession(ctx, sessionId, String(workspace.id))
        sessionResults.push({
          workspaceId: String(workspace.id),
          sessionId,
          ok: true,
          newSessionId: result.sessionId,
          copied: result.copied,
        })
      } catch (error) {
        sessionResults.push({
          workspaceId: String(workspace.id),
          sessionId,
          ok: false,
          code: error instanceof MoveError ? error.code : 'move-failed',
          error: describeError(error),
        })
      }
    }
  }
  return { workspaces: workingDirectoryResults, sessions: sessionResults }
}

/**
 * Answer one permanent-deletion request. The Client confirms destruction first;
 * this endpoint re-validates and then removes the stored log.
 * @param ctx - host context.
 * @param request - incoming HTTP request.
 * @param response - outgoing HTTP response.
 */
async function serveDeleteSession(ctx, request, response) {
  try {
    if (request.method !== 'POST') {
      respond(response, 405, failure('method-not-allowed', 'Delete requests must use POST.'))
      return
    }
    if (!admitOwnerJson(ctx, request, response)) return
    let body
    try {
      body = await readJsonBody(request)
    } catch {
      respond(response, 400, failure('invalid-body', 'The request body is not valid JSON.'))
      return
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body) || typeof body.sessionId !== 'string' || body.sessionId === '') {
      respond(response, 400, failure('invalid-body', 'A sessionId is required.'))
      return
    }
    const result = await deleteSession(ctx, body.sessionId)
    respond(response, 200, { ok: true, ...result })
  } catch (error) {
    if (error instanceof MoveError) {
      respond(response, error.status, failure(error.code, error.message, error.details))
      return
    }
    ctx.logger.warn('move-to-workspace: delete failed unexpectedly: ' + describeError(error))
    respond(response, 500, failure('delete-failed', 'Deleting the conversation failed unexpectedly.'))
  }
}

/**
 * Permanently remove one conversation: detach its workspace accounting, drop
 * archive/pin membership, delete the stored log directory and its projection
 * cache row, then tell connected Clients to drop the row. Refuses live Sessions
 * and subagent children, and validates the stored log location before any
 * registry mutation so a failed delete leaves the conversation where it was.
 * @param ctx - host context.
 * @param sessionId - Session to delete.
 * @returns confirmation of the removed log.
 */
export async function deleteSession(ctx, sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) {
    throw new MoveError(400, 'invalid-session-id', `"${sessionId}" is not a stored Session id.`)
  }
  if (mutationsInFlight.has(sessionId)) {
    throw new MoveError(409, 'session-busy', 'Another move or delete is already running for this conversation.')
  }
  mutationsInFlight.add(sessionId)
  try {
    return await deleteSessionLocked(ctx, sessionId)
  } finally {
    mutationsInFlight.delete(sessionId)
  }
}

/**
 * The delete operation proper; the caller owns the in-flight reservation.
 * @param ctx - host context.
 * @param sessionId - Session to delete.
 * @returns confirmation of the removed log and cache row.
 */
async function deleteSessionLocked(ctx, sessionId) {
  const registry = ctx.workspaceRegistry
  const persistence = ctx.sessionPersistence
  let snapshot
  try {
    snapshot = await persistence.stat(sessionId)
  } catch (error) {
    throw new MoveError(409, 'session-unreadable', 'This conversation log cannot be read, so it cannot be deleted safely: ' + describeError(error))
  }
  if (snapshot === undefined) {
    throw new MoveError(404, 'session-not-found', 'That conversation no longer exists.')
  }
  if (snapshot.header.origin === 'subagent') {
    throw new MoveError(400, 'subagent-session', 'A subagent conversation cannot be deleted on its own.')
  }
  assertSessionClosed(ctx, sessionId)

  // Resolve the log location from the public `stat` snapshot before touching
  // any registry state. The backend's `locate` helper is private and would
  // leave the conversation ungrouped if it ever disappeared.
  const logDirectory = sessionLogDirectory(snapshot.location, sessionId)
  if (logDirectory === undefined) {
    if (snapshot.location === undefined) {
      throw new MoveError(409, 'session-unmaterialized', 'This conversation has no stored log yet, so there is nothing to delete.')
    }
    throw new MoveError(500, 'delete-unsafe-path', 'The stored log location is not the conversation\u2019s own directory, so nothing was deleted.')
  }
  let directoryInfo
  try {
    directoryInfo = await lstat(logDirectory)
  } catch (error) {
    if (!isErrorCode(error, 'ENOENT')) {
      throw new MoveError(409, 'session-unreadable', 'The stored log directory cannot be inspected, so it was not deleted: ' + describeError(error))
    }
    directoryInfo = undefined
  }
  if (directoryInfo !== undefined && (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink())) {
    throw new MoveError(500, 'delete-unsafe-path', 'The stored log location is not the conversation\u2019s own directory, so nothing was deleted.')
  }

  // Capture the exact grouping state so a failed removal can put it back.
  const owners = []
  for (const workspace of registry.list()) {
    const index = workspace.sessionIds.indexOf(sessionId)
    if (index === -1) continue
    owners.push({ workspace, anchor: workspace.sessionIds[index + 1] })
  }
  const archived = registry.archivedSessionIds.includes(sessionId)
  const pinned = registry.pinnedSessionIds.includes(sessionId)

  try {
    for (const owner of owners) await owner.workspace.detachSession(sessionId)
    if (archived) await registry.unarchiveSession(sessionId)
    if (pinned) await registry.unpinSession(sessionId)
    // A tab can open the Session between the first check and this point.
    assertSessionClosed(ctx, sessionId)
  } catch (error) {
    const restored = await restoreMembership(ctx, registry, sessionId, owners, archived, pinned)
    if (error instanceof MoveError) {
      throw new MoveError(error.status, error.code, error.message, { ...error.details, restored })
    }
    throw new MoveError(500, 'delete-failed', 'The conversation grouping could not be cleared before deletion: ' + describeError(error), { restored })
  }

  let removed = false
  if (directoryInfo !== undefined) {
    try {
      await rm(logDirectory, { recursive: true, force: true })
      removed = true
    } catch (error) {
      const restored = await restoreMembership(ctx, registry, sessionId, owners, archived, pinned)
      throw new MoveError(500, 'delete-failed', 'The conversation log could not be removed: ' + describeError(error), { restored })
    }
  }

  const cacheRemoved = await removeProjectionCacheRow(ctx, sessionId)
  try {
    ctx.emit('api-session/removed', sessionId)
  } catch (error) {
    ctx.logger.warn('move-to-workspace: could not announce the removed Session "' + sessionId + '": ' + describeError(error))
  }
  return {
    sessionId,
    removedLog: removed || directoryInfo === undefined,
    logDirectory,
    cacheRemoved,
    ...(directoryInfo === undefined ? { missing: true } : {}),
  }
}

/**
 * The Session's own log directory, resolved from a public persistence location.
 * The directory name must be the Session id: the JSONL backend stores each
 * Session as `<root>/<encoded-cwd>/<sessionId>/session.v<N>.jsonl`, so anything
 * else is not safe to remove recursively.
 * @param location - `SessionPersistenceSnapshot.location`.
 * @param sessionId - Session the location belongs to.
 * @returns the directory, or undefined when the location is absent or unsafe.
 */
export function sessionLogDirectory(location, sessionId) {
  if (location === null || typeof location !== 'object') return undefined
  if (typeof location.path !== 'string' || !isAbsolute(location.path)) return undefined
  const directory = dirname(location.path)
  if (basename(directory) !== sessionId) return undefined
  const parent = dirname(directory)
  if (parent === directory || parent === parse(directory).root) return undefined
  if (directory === homedir()) return undefined
  return directory
}

/**
 * Refuse deletion while a live Client Session or Agent still owns the log.
 * @param ctx - host context.
 * @param sessionId - Session to check.
 */
function assertSessionClosed(ctx, sessionId) {
  const liveSession = ctx.get('sessions')?.get(sessionId)
  const liveAgent = ctx.get('agents')?.get(sessionId)
  if (liveSession !== undefined || liveAgent !== undefined) {
    throw new MoveError(409, 'session-live', 'This conversation is currently open. Close it before deleting its log.')
  }
}

/**
 * Re-apply the workspace/archive/pin state captured before a failed deletion.
 * Best-effort: every step is reported, and the caller tells the user when the
 * grouping could not be fully restored.
 * @param ctx - host context.
 * @param registry - workspace registry.
 * @param sessionId - Session being restored.
 * @param owners - captured owning workspaces and position anchors.
 * @param archived - whether the Session was archived.
 * @param pinned - whether the Session was pinned.
 * @returns whether every captured membership and flag was restored.
 */
async function restoreMembership(ctx, registry, sessionId, owners, archived, pinned) {
  let restored = true
  for (const owner of owners) {
    try {
      await owner.workspace.attachSession(sessionId)
      if (typeof owner.workspace.insertSessionBefore === 'function') {
        await owner.workspace.insertSessionBefore(sessionId, owner.anchor)
      }
    } catch (error) {
      restored = false
      ctx.logger.warn('move-to-workspace: could not restore "' + sessionId + '" to "' + owner.workspace.id + '": ' + describeError(error))
    }
  }
  if (archived) {
    try {
      await registry.archiveSession(sessionId)
    } catch (error) {
      restored = false
      ctx.logger.warn('move-to-workspace: could not re-archive "' + sessionId + '": ' + describeError(error))
    }
  }
  if (pinned) {
    try {
      await registry.pinSession(sessionId)
    } catch (error) {
      restored = false
      ctx.logger.warn('move-to-workspace: could not re-pin "' + sessionId + '": ' + describeError(error))
    }
  }
  return restored
}

/**
 * Best-effort removal of the projection-cache row. The cache has no public
 * delete method, so this derives the documented file name under the current
 * DSH home; a leftover row is inert.
 * @param ctx - host context.
 * @param sessionId - Session whose cache row to remove.
 * @returns whether the row is gone (including when it never existed).
 */
async function removeProjectionCacheRow(ctx, sessionId) {
  try {
    await rm(projectionCachePath(sessionId), { force: true })
    return true
  } catch (error) {
    ctx.logger.warn('move-to-workspace: projection cache row for "' + sessionId + '" was not removed: ' + describeError(error))
    return false
  }
}

/** Current DSH data directory, honoring the CLI's DSH_HOME override. */
function dshHome() {
  const override = process.env.DSH_HOME
  return typeof override === 'string' && override.trim() !== '' ? override : join(homedir(), '.dsh')
}

/** Documented projection-cache filename for one Session id. */
function projectionCachePath(sessionId) {
  return join(dshHome(), 'storages', 'session_projcache', 'sessions', sessionId + '.json')
}

/**
 * Answer one JSON failure.
 * @param code - machine-readable failure code.
 * @param message - developer-facing explanation.
 * @param details - extra JSON-safe fields.
 * @returns the response payload.
 */
function failure(code, message, details = {}) {
  return { ok: false, code, message, ...details }
}

/** Write one JSON response once. */
function respond(response, status, payload) {
  if (response.writableEnded || response.headersSent === true) return
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  response.end(JSON.stringify(payload))
}

/**
 * Read and bound one JSON request body.
 * @param request - incoming request.
 * @returns the parsed body.
 */
function readJsonBody(request, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    const fail = (error) => {
      if (settled) return
      settled = true
      request.resume?.()
      reject(error)
    }
    request.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > limit) {
        fail(new Error('body-too-large'))
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (settled) return
      settled = true
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch (error) {
        reject(error)
      }
    })
    request.on('error', fail)
    request.on('aborted', () => fail(new Error('request-aborted')))
    request.on('close', () => fail(new Error('request-closed')))
  })
}

/** Whether one failure carries an exact name. */
function isErrorName(error, name) {
  return error instanceof Error && error.name === name
}

/** Whether one failure carries an exact stable code. */
function isErrorCode(error, code) {
  return error !== null && typeof error === 'object' && error.code === code
}

/** Short description of a failure for logs and response messages. */
function describeError(error) {
  const message = error instanceof Error ? error.message : String(error)
  return message.length > 300 ? `${message.slice(0, 300)}…` : message
}
