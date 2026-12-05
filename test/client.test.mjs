import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFile } from 'node:fs/promises'

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')

const WORKSPACES = {
  items: [
    { workspaceId: 'w1', title: 'Target', path: '/tmp/target', sessionIds: [] },
    { workspaceId: 'w2', title: 'Second', path: '/tmp/second', sessionIds: [] },
  ],
  archivedSessionIds: [],
  pinnedSessionIds: [],
}

function loadClient(workspaces = WORKSPACES) {
  const registrations = []
  const menuContributions = []
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (initial) => [initial, () => {}],
    useEffect() {},
    useRef() {
      return { current: null }
    },
  }
  let definition
  const window = {
    __ModuleLoader__: {
      load(value) {
        definition = value
      },
    },
  }
  vm.runInNewContext(source, {
    window,
    document: undefined,
    fetch: () => Promise.reject(new Error('offline')),
    AbortController,
    console,
    setTimeout,
    clearTimeout,
  })
  const module = definition.factory((name) => (name === 'react' ? react : {}))
  const ctx = {
    locale: { bind: () => (key) => key === 'dialog.description' ? 'Copy {title}' : key, register() {} },
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    slots: {
      inject(_name, callback) {
        callback()
      },
      register(spec, component) {
        registrations.push({ spec, component })
        return () => {}
      },
    },
    contextMenus: {
      register(contribution) {
        menuContributions.push(contribution)
        return () => {}
      },
    },
    get(key) {
      if (key === 'uiWorkspace') return { pickDirectory: async () => null, openSession() {} }
      if (key === 'workspaces') {
        return {
          create: async () => ({ workspaceId: 'w3', sessionIds: [] }),
          list: { getSnapshot: () => workspaces },
        }
      }
      return undefined
    },
  }
  module.apply(ctx)
  return { registrations, react, menuContributions }
}

function slotProps(overrides = {}) {
  return {
    useWorkspaces: (selector) => selector(WORKSPACES),
    t: (key) => key === 'dialog.description' ? 'Copy {title}' : key,
    onMoved() {},
    pickDirectory: async () => null,
    createWorkspace: async () => ({ workspaceId: 'w3', sessionIds: [] }),
    ...overrides,
  }
}

function called(node) {
  let current = node
  while (typeof current?.type === 'function') current = current.type(current.props)
  return current
}

function textOf(node) {
  if (node === undefined || node === null || node === false) return []
  if (typeof node === 'string' || typeof node === 'number') return [String(node)]
  if (Array.isArray(node)) return node.flatMap(textOf)
  return textOf(node.children)
}

test('registers the structured session actions, icons, and dialog overlays', () => {
  const { registrations, menuContributions } = loadClient()
  const move = menuContributions.find((entry) => entry.id === 'move-to-workspace.move')
  assert.ok(move, 'move contribution exists')
  assert.equal(move.target, 'session')
  assert.equal(move.order, 350)
  const remove = menuContributions.find((entry) => entry.id === 'move-to-workspace.delete')
  assert.ok(remove, 'delete contribution exists')
  assert.equal(remove.target, 'session')
  assert.equal(remove.order, 700)
  const deleteAction = remove.resolve({ sessionId: 's1', displayTitle: 'Row' })[0]
  assert.equal(deleteAction.danger, true)
  assert.equal(deleteAction.separatorBefore, true)
  assert.equal(deleteAction.afterContent, true, 'Delete sorts into the footer after Archive')

  const icons = registrations.filter((entry) => entry.spec.name === 'contextMenu.icon').map((entry) => entry.spec.key)
  assert.deepEqual(icons.sort(), ['move-to-workspace.delete', 'move-to-workspace.move', 'move-to-workspace.organize'])

  const organize = menuContributions.find((entry) => entry.id === 'move-to-workspace.organize')
  assert.ok(organize, 'organize contribution exists')
  assert.equal(organize.target, 'workspace')
  assert.equal(organize.order, 150)
  const organizeAll = menuContributions.find((entry) => entry.id === 'move-to-workspace.organize-all')
  assert.ok(organizeAll, 'global organize contribution exists for ungrouped conversations')
  assert.equal(organizeAll.target, 'session')
  assert.equal(organizeAll.order, 40)
  assert.equal(organizeAll.resolve({ sessionId: 's1', displayTitle: 'Row' }).length, 1)
  const grouped = loadClient({
    ...WORKSPACES,
    items: WORKSPACES.items.map((workspace) => workspace.workspaceId === 'w1' ? { ...workspace, sessionIds: ['s1'] } : workspace),
  })
  const groupedOrganize = grouped.menuContributions.find((entry) => entry.id === 'move-to-workspace.organize-all')
  assert.equal(groupedOrganize.resolve({ sessionId: 's1', displayTitle: 'Row' }).length, 0, 'a grouped conversation has no global organize entry')

  for (const id of ['move-to-workspace.dialog', 'move-to-workspace.organize', 'move-to-workspace.delete']) {
    const overlay = registrations.find((entry) => entry.spec.id === id)
    assert.ok(overlay, 'overlay ' + id + ' exists')
    assert.equal(overlay.spec.name, 'shell.overlay')
  }

  assert.equal(registrations.filter((entry) => entry.spec.id === 'rename').length, 0, 'the native Rename row is no longer shadowed')
  assert.equal(registrations.filter((entry) => entry.spec.id === 'delete-conversation').length, 0, 'no legacy delete row')
  assert.equal(registrations.filter((entry) => entry.spec.id === 'move-to-workspace').length, 0, 'no legacy move row')
  assert.equal(
    registrations.filter((entry) => entry.spec.name === 'sidebar.workspaces.session.menu.item').length,
    0,
    'the legacy session menu slot is no longer used',
  )
})

test('the move action is offered for ordinary rows and withdrawn for archived rows', () => {
  const { menuContributions } = loadClient()
  const move = menuContributions.find((entry) => entry.id === 'move-to-workspace.move')
  assert.equal(move.resolve({ sessionId: 's1', displayTitle: 'Row' }).length, 1)
  const archived = loadClient({ ...WORKSPACES, archivedSessionIds: ['s1'] })
  const archivedMove = archived.menuContributions.find((entry) => entry.id === 'move-to-workspace.move')
  assert.equal(archivedMove.resolve({ sessionId: 's1', displayTitle: 'Row' }).length, 0)
})

test('the organize action opens a preview scoped to its workspace', () => {
  const { registrations, menuContributions } = loadClient()
  const organize = menuContributions.find((entry) => entry.id === 'move-to-workspace.organize')
  const action = organize.resolve({ workspaceId: 'w1', path: '/tmp/target', displayTitle: 'Target' })[0]
  action.run()
  const overlay = registrations.find((entry) => entry.spec.id === 'move-to-workspace.organize').component
  const tree = called(overlay(slotProps()))
  const text = textOf(tree)
  assert.ok(text.includes('organize.title'), 'dialog title is rendered')
  assert.ok(text.includes('organize.scope'), 'the workspace scope is named')
  assert.ok(text.includes('organize.loading'), 'dialog starts by loading the plan')
})

test('the delete action asks for confirmation before removing anything', () => {
  const { registrations, menuContributions } = loadClient()
  const remove = menuContributions.find((entry) => entry.id === 'move-to-workspace.delete')
  const action = remove.resolve({ sessionId: 's1', displayTitle: 'Delete me' })[0]
  action.run()
  const overlay = registrations.find((entry) => entry.spec.id === 'move-to-workspace.delete').component
  const tree = called(overlay(slotProps()))
  const text = textOf(tree)
  assert.ok(text.includes('delete.title'), 'confirmation title is rendered')
  assert.ok(text.includes('delete.warning'), 'destructive warning is rendered')
  assert.ok(text.includes('delete.confirm'), 'confirm button is rendered')
  assert.ok(text.includes('delete.description'), 'conversation description is rendered')
  assert.ok(text.includes('s1'), 'the session id is shown')
})

test('the move action opens a dialog that can register a new workspace', () => {
  const { registrations, menuContributions } = loadClient()
  const move = menuContributions.find((entry) => entry.id === 'move-to-workspace.move')
  const action = move.resolve({ sessionId: 's1', displayTitle: 'Row' })[0]
  action.run()
  const overlay = registrations.find((entry) => entry.spec.id === 'move-to-workspace.dialog').component
  const tree = called(overlay(slotProps()))
  const text = textOf(tree)
  assert.ok(text.includes('dialog.create'), 'create-workspace row is rendered')
  assert.ok(text.includes('confirm'), 'confirm button is rendered')
  assert.ok(text.includes('Target'), 'existing workspace is listed')
  assert.ok(text.includes('Copy Row'), 'conversation title is retained')
})
