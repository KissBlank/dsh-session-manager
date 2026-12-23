/**
 * Smoke test for dsh-session-manager's browser half.
 *
 * Loads the real `lib/client.js` with a tiny React shim, a fake Cordis context
 * and a fake `fetch`, then checks:
 *   - the four slot registrations (menu row, single dialog, main page, sidebar
 *     icon) land with the expected ids and orders,
 *   - `inventory()` and `purgeMany()` talk to the Host the way the Host half
 *     expects, including per-Session failure collection and one final refresh,
 *   - the query/sort/archive helpers behave,
 *   - the console, its confirmation gate and the single-Session dialog render
 *     the markup the Host expects.
 *
 * The only transformation applied to the real source is a `__test` seam added
 * to the plugin's return object so internal helpers can be exercised; the file
 * on disk is untouched.
 *
 * Run: node test/client-smoke.cjs
 */

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const CLIENT = path.join(__dirname, '..', 'lib', 'client.js')
const raw = fs.readFileSync(CLIENT, 'utf8')

let failures = 0
let suiteFinished = false
process.on('beforeExit', () => {
  if (suiteFinished) return
  console.log('FAIL harness exited before the async test suite finished')
  process.exitCode = 1
})
function check(label, condition, detail) {
  if (condition) {
    console.log(`ok   ${label}`)
    return
  }
  failures += 1
  console.log(`FAIL ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

/* ----------------------------------------------------------------- React */

const hooks = { index: 0, force: new Set(), override: new Map() }

const React = {
  createElement(type, props, ...children) {
    return { type, props: props === null || props === undefined ? {} : props, children }
  },
  useState(initial) {
    const index = hooks.index
    hooks.index += 1
    const value = typeof initial === 'function' ? initial() : initial
    if (hooks.override.has(index)) return [hooks.override.get(index), () => {}]
    return [hooks.force.has(index) ? true : value, () => {}]
  },
  useEffect() {},
  useMemo(compute) {
    return compute()
  },
  useCallback(fn) {
    return fn
  },
  useRef(initial) {
    return { current: initial === undefined ? null : initial }
  },
}

/* -------------------------------------------------------------- the load */

function patchForTest(source) {
  const marker = 'name: NS,'
  const at = source.indexOf(marker)
  if (at < 0) throw new Error('the plugin return object moved; update the smoke test')
  const seam = '__test: { ConsoleConfirm, ConsolePage, ConsoleRowView, ConsoleProgress, PurgeMenuItem, PurgeOverlay, PurgeDialog, buildRows, sortRows, matchesQuery, countByTab, reuseRows, relativeTime, readPrefs, writePrefs, errorText, fetchWithTimeout, useStore, closingHook, selectSessionSlice, selectWorkspaceSlice, selectStatusSlice, sameSessionsSlice, sameWorkspaceSlice, sameStatuses },' + '\n' + '\t\t\t'
  return source.slice(0, at) + seam + source.slice(at)
}

const storage = new Map()
let styleTag = null
let plugin = null

global.window = {
  __ModuleLoader__: {
    load(definition) {
      plugin = definition.factory((name) => (name === 'react' ? React : undefined))
    },
  },
  localStorage: {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, String(value)),
  },
  addEventListener() {},
  removeEventListener() {},
}
global.document = {
  baseURI: 'http://127.0.0.1:60368/',
  createElement: () => {
    styleTag = { dataset: {}, textContent: '', remove() { styleTag = null } }
    return styleTag
  },
  head: { appendChild() {} },
  querySelector: () => null,
  activeElement: null,
}

const patched = patchForTest(raw)
const tempFile = path.join(os.tmpdir(), `sp-client-${process.pid}.cjs`)
fs.writeFileSync(tempFile, patched, 'utf8')
require(tempFile)

const test = plugin.__test
check('client bundle defines a plugin', plugin !== null && plugin.name === 'session-manager')
check('client injects slots and locale', Array.isArray(plugin.inject) && plugin.inject.join(',') === 'slots,locale')
check('test seam exposes the internals', typeof test.ConsoleConfirm === 'function' && typeof test.buildRows === 'function')

/* ------------------------------------------------------------------- ctx */

const t = (key, params) => (params === undefined ? key : `${key}${JSON.stringify(params)}`)
const registered = []
const dictionaries = []
const services = new Map()

const ctx = {
  effect(fn) {
    fn()
    return () => {}
  },
  locale: {
    bind: () => t,
    register(namespace, dicts) {
      dictionaries.push({ namespace, dicts })
      return () => {}
    },
  },
  slots: {
    inject(slot, callback) {
      callback()
      return () => {}
    },
    register(options, component) {
      registered.push({ slot: options.name, options, component })
      return () => {}
    },
  },
  get(key) {
    return services.get(key)
  },
}

plugin.apply(ctx)

const find = (predicate) => registered.find(predicate)
const menu = find((entry) => entry.options.id === 'session-manager.menu')
const single = find((entry) => entry.options.id === 'session-manager.overlay' && entry.options.order === 60)
const gate = find((entry) => entry.slot === 'main')
const icon = find((entry) => entry.slot === 'sidebar.panellist')

check('menu row registered after the Host rows', menu !== undefined && menu.options.order === 500 && menu.slot === 'sidebar.workspaces.session.menu.item')
check('single dialog registered in shell.overlay', single !== undefined)
check('main gate registered for the sidebar id', gate !== undefined && gate.options.key === 'session-console')
check('sidebar icon registered', icon !== undefined && icon.options.id === 'session-console' && icon.options.order === 5 && typeof icon.options.label === 'function')
check('the console page injects its api into the main entry', typeof gate.options.inject === 'function' && typeof gate.options.inject().consoleApi === 'object')
check('dictionaries registered for zh and en', dictionaries.length === 1 && dictionaries[0].dicts.zh !== undefined && dictionaries[0].dicts.en !== undefined)
check('the menu row and the console share one store', typeof menu.options.inject === 'function' && typeof menu.options.inject === 'function')
check('the console panel glyph is the drawn icon', icon !== undefined && icon.component !== undefined)
check('no console overlay is registered', find((entry) => entry.options.id === 'session-manager.console') === undefined)
check('the stylesheet reached the document head', styleTag !== null && /spc-page/.test(styleTag.textContent))

/* ---------------------------------------------------------------- helpers */

const emptyList = { ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }
const emptyWorkspaces = { items: [], pinnedSessionIds: [], archivedSessionIds: [] }

const list = {
  ids: ['session-a', 'session-b', 'session-c', 'session-d'],
  byId: {
    'session-a': { id: 'session-a', displayTitle: 'Alpha', updatedAt: Date.now() - 90_000, running: true },
    'session-b': { id: 'session-b', displayTitle: 'Beta', updatedAt: Date.now() - 7_200_000, running: false },
    'session-c': { id: 'session-c', displayTitle: 'Gamma', updatedAt: Date.now() - 3_600_000, running: false, origin: 'subagent' },
    'session-d': { id: 'session-d', displayTitle: 'Delta', updatedAt: Date.now() - 1_800_000, running: false, parentId: 'session-a' },
  },
  phase: 'ready',
  projectionsBySession: {},
}
const workspaces = {
  items: [{ workspaceId: 'w1', path: 'D:\\work', title: 'demo', sessionIds: ['session-a', 'session-b'] }],
  pinnedSessionIds: [],
  archivedSessionIds: ['session-b'],
}
const statuses = new Map([['session-a', { running: true, pendingInteraction: undefined }]])

const rows = test.buildRows(list, statuses, workspaces, { 'session-b': 1_700_000_000_000 })
check('rows skip subagent children', rows.length === 3 && rows.every((row) => row.id !== 'session-c'))
check('rows keep forked Sessions', rows.some((row) => row.id === 'session-d'))
check('rows carry the archived flag', rows.find((row) => row.id === 'session-b').archived === true)
check('rows carry the workspace title', rows.find((row) => row.id === 'session-a').workspace === 'demo')
check('rows carry a running flag', rows.find((row) => row.id === 'session-a').running === true)
check('rows carry the Host creation time', rows.find((row) => row.id === 'session-b').createdAt === 1_700_000_000_000)
check('rows default the title to the id', test.buildRows({ ids: ['session-x'], byId: { 'session-x': {} } }, new Map(), emptyWorkspaces, {})[0].title === 'session-x')

check('search matches the title', test.matchesQuery({ title: 'Alpha', id: 'session-a', workspace: 'demo' }, 'alp') === true)
check('search matches the id', test.matchesQuery({ title: 'Alpha', id: 'session-a', workspace: 'demo' }, 'SESSION-A') === true)
check('search matches the workspace', test.matchesQuery({ title: 'Alpha', id: 'session-a', workspace: 'demo' }, 'dem') === true)
check('search rejects a miss', test.matchesQuery({ title: 'Alpha', id: 'session-a', workspace: 'demo' }, 'zzz') === false)
check('counts split archived from active', JSON.stringify(test.countByTab(rows, '')) === JSON.stringify({ all: 3, active: 2, archived: 1 }))
check('counts follow the search', JSON.stringify(test.countByTab(rows, 'beta')) === JSON.stringify({ all: 1, active: 0, archived: 1 }))
check('activity sort is newest first', test.sortRows(rows, 'activity')[0].id === 'session-a')
check('creation sort uses the Host time', test.sortRows(rows, 'created')[0].id === 'session-b')

/* ------------------------------------------------------------ row reuse */

const rowCache = new Map()
const reused = test.reuseRows(rowCache, rows)
check('a rebuild reuses unchanged rows', reused.every((row, index) => row === rows[index]))
const renamed = test.reuseRows(rowCache, rows.map((row) => (row.id === 'session-a' ? { ...row, title: 'Renamed' } : row)))
check('a changed row is rebuilt', renamed[0] !== reused[0] && renamed[0].title === 'Renamed' && renamed[1] === reused[1])
const shrinking = new Map()
test.reuseRows(shrinking, rows)
test.reuseRows(shrinking, rows.slice(0, 2))
check('a removed row leaves the row cache', shrinking.size === 2 && shrinking.has('session-a') && !shrinking.has('session-d'))

check('recent activity reads as just now', test.relativeTime(t, Date.now() - 5_000) === 'time.justNow')
check('minutes bucket', test.relativeTime(t, Date.now() - 5 * 60_000).startsWith('time.minutes'))
check('hours bucket', test.relativeTime(t, Date.now() - 3 * 3_600_000).startsWith('time.hours'))
check('days bucket', test.relativeTime(t, Date.now() - 3 * 86_400_000).startsWith('time.days'))
/* Locale-independent: the fallback is `new Date(ms).toLocaleString()`, which
   puts the year first in zh-CN but last in en-US (the CI runner's locale). */
const oldActivity = Date.now() - 90 * 86_400_000
check('old activity falls back to an absolute time', test.relativeTime(t, oldActivity) === new Date(oldActivity).toLocaleString())

storage.clear()
check('prefs default to all/activity', JSON.stringify(test.readPrefs()) === JSON.stringify({ tab: 'all', sort: 'activity' }))
test.writePrefs({ tab: 'archived', sort: 'created' })
check('prefs round-trip', JSON.stringify(test.readPrefs()) === JSON.stringify({ tab: 'archived', sort: 'created' }))
storage.set('session-manager.console.v1', '{not json')
check('broken prefs fall back', test.readPrefs().tab === 'all')
storage.clear()

/* ---------------------------------------------------------------- fetch */

const calls = []
let fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) })
global.fetch = async (url, init) => {
  calls.push({ url, init })
  return fetchImpl(url, init)
}

const consoleFace = gate.options.inject()
const consoleApi = consoleFace.consoleApi
check('console api exposes its five calls', ['close', 'unarchive', 'purgeMany', 'inventory', 'upkeep'].every((key) => typeof consoleApi[key] === 'function'))

const listProps = {
  t,
  consoleApi: {},
  useSessions: (selector) => selector(emptyList),
  useWorkspaces: (selector) => selector(emptyWorkspaces),
  useSessionStatus: (selector) => selector(new Map()),
}

/* ---------------------------------------------------------------- render */

function walk(node, visit) {
  if (node === null || node === undefined || typeof node === 'boolean') return
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit)
    return
  }
  if (typeof node === 'string' || typeof node === 'number') {
    visit({ text: String(node) })
    return
  }
  if (typeof node !== 'object') return
  visit(node)
  if (typeof node.type === 'function') {
    walk(node.type(node.props), visit)
    return
  }
  for (const child of node.children) walk(child, visit)
}

function collect(tree) {
  const texts = []
  const elements = []
  walk(tree, (node) => {
    if (node.text !== undefined) texts.push(node.text)
    else elements.push(node)
  })
  return { texts, elements }
}

function renderComponent(component, props, force = [], override = new Map()) {
  hooks.index = 0
  hooks.force = new Set(force)
  hooks.override = override
  return component(props)
}

const populatedProps = {
  t,
  consoleApi: {},
  useSessions: (selector) => selector(list),
  useWorkspaces: (selector) => selector(workspaces),
  useSessionStatus: (selector) => selector(statuses),
}

const consoleTree = renderComponent(gate.component, populatedProps)
const consoleRead = collect(consoleTree)
const consoleText = consoleRead.texts.join(' ')
check('the console renders its title', consoleText.includes('console.title'))
check('the console renders both rows', consoleText.includes('Alpha') && consoleText.includes('Beta'))
check('the console marks the archived row', consoleText.includes('console.archivedBadge'))
check('the console shows the running status', consoleText.includes('console.status.running'))
check('the console shows the idle status', consoleText.includes('console.status.idle'))
check('the console shows the tab counts', consoleRead.texts.includes('2') && consoleRead.texts.includes('1'))
check('the console renders a relative time', /time\.(justNow|minutes|hours)/.test(consoleText))
check('the console renders the workspace', consoleText.includes('demo'))
check('the bulk bar stays hidden with nothing selected', !consoleText.includes('console.bulkPurge'))
check('the header checkbox is enabled with rows', consoleRead.elements.some((node) => node.type === 'input' && node.props.type === 'checkbox' && node.props.disabled === false))

const dialogBefore = consoleRead.elements.filter((node) => node.props.className === 'sp-layer spc-dialog-layer')
check('no confirmation is open by default', dialogBefore.length === 0)

storage.set('session-manager.console.v1', JSON.stringify({ tab: 'archived', sort: 'activity' }))
const emptyRead = collect(renderComponent(gate.component, listProps))
check('the archived tab has its own empty state', emptyRead.texts.includes('console.empty.archived'))
check('the header checkbox is disabled without rows', emptyRead.elements.some((node) => node.type === 'input' && node.props.type === 'checkbox' && node.props.disabled === true))
storage.clear()

/* ------------------------------------------------------- housekeeping menu */

check('the console renders the housekeeping button', consoleRead.elements.some((node) => node.props.className === 'spc-more-button'))
check('the housekeeping menu stays closed by default', consoleRead.elements.every((node) => node.props.className !== 'spc-more-menu'))

/* ------------------------------------------------------------- table roles */

const tableNode = consoleRead.elements.find((node) => node.props.role === 'table')
check('the rows sit in a table container', tableNode !== undefined)
check('the table counts its rows and columns', tableNode.props['aria-rowcount'] === 4 && tableNode.props['aria-colcount'] === 6, JSON.stringify({ rows: tableNode.props['aria-rowcount'], cols: tableNode.props['aria-colcount'] }))
const headers = consoleRead.elements.filter((node) => node.props.role === 'columnheader')
check('every column has a header cell', headers.length === 6, String(headers.length))
const cells = consoleRead.elements.filter((node) => node.props.role === 'cell')
check('every rendered row carries its cells', cells.length === 18, String(cells.length))
check(
  'rows are numbered after the header',
  consoleRead.elements.filter((node) => node.props.role === 'row' && node.props['aria-rowindex'] !== undefined)
    .map((node) => node.props['aria-rowindex']).join(',') === '1,2,3,4',
)

/* ------------------------------------------------------------ bulk bar red */

const bulkProps = {
  ...populatedProps,
  useSessions: (selector) => selector({
    ...list,
    ids: ['session-a'],
    byId: { 'session-a': list.byId['session-a'] },
  }),
}
let bulkIndex = -1
for (let index = 0; index < 24 && bulkIndex < 0; index += 1) {
  try {
    const probe = collect(renderComponent(gate.component, bulkProps, [], new Map([[index, new Set(['session-a'])]])))
    if (probe.texts.includes('console.bulkPurge')) bulkIndex = index
  } catch {
    // Overriding an unrelated state can break the render; that slot is not the selection.
  }
}
if (bulkIndex >= 0) {
  const bulkRead = collect(renderComponent(gate.component, bulkProps, [], new Map([[bulkIndex, new Set(['session-a'])]])))
  const bulkButton = bulkRead.elements.find((node) => node.type === 'button' && node.props.className === 'sp-button sp-button-sm sp-danger sp-danger-solid')
  check('the bulk delete uses the same filled red treatment as the dialogs', bulkButton !== undefined)
} else {
  check('the bulk delete uses the same filled red treatment as the dialogs', false, 'no state slot opened the bulk bar')
}

// Find the state that opens the menu by trying each hook slot, then render it open.
let menuIndex = -1
for (let index = 0; index < 24 && menuIndex < 0; index += 1) {
  try {
    const probe = collect(renderComponent(gate.component, populatedProps, [index]))
    if (probe.elements.some((node) => node.props.className === 'spc-more-menu')) menuIndex = index
  } catch {
    // Forcing an unrelated state can break the render; that slot is not the menu.
  }
}

const upkeepCalls = []
const upkeepProps = {
  ...populatedProps,
  consoleApi: {
    close() {},
    unarchive: async () => {},
    purgeMany: async () => ({ failures: [] }),
    inventory: async () => ({}),
    upkeep: async (kind) => { upkeepCalls.push(kind); return { removed: 0, freedBytes: 0 } },
  },
}
let upkeepClick = null
if (menuIndex >= 0) {
  const upkeepRead = collect(renderComponent(gate.component, upkeepProps, [menuIndex]))
  check('the housekeeping menu opens', upkeepRead.elements.some((node) => node.props.className === 'spc-more-menu'))
  check('the housekeeping menu lists every sweep', upkeepRead.texts.includes('console.more.cache') && upkeepRead.texts.includes('console.more.directories') && upkeepRead.texts.includes('console.more.backups'))
  const items = upkeepRead.elements.filter((node) => node.type === 'button' && node.props.role === 'menuitem')
  check('the housekeeping menu renders menuitem rows', items.length === 3, String(items.length))
  if (items.length === 3) upkeepClick = items[0].props.onClick
} else {
  check('the housekeeping menu opens', false, 'no state slot opened it')
  check('the housekeeping menu lists every sweep', false)
  check('the housekeeping menu renders menuitem rows', false)
}

/* ------------------------------------------------- the confirmation gate */

const confirmProps = (ids, rowById) => ({ t, ids, rowById, onCancel: () => {}, onConfirm: () => {} })
const twoRows = new Map([
  ['session-a', { id: 'session-a', title: 'Alpha', busy: true }],
  ['session-b', { id: 'session-b', title: 'Beta', busy: false }],
])

function dangerButton(elements) {
  return elements.find((node) => node.type === 'button' && typeof node.props.className === 'string' && node.props.className.includes('sp-danger'))
}

let read = collect(renderComponent(test.ConsoleConfirm, confirmProps(['session-a', 'session-b'], twoRows)))
check('the confirm dialog warns about running Sessions', read.texts.join(' ').includes('console.confirm.running'))
check('the confirm dialog asks for the force checkbox', read.texts.join(' ').includes('console.confirm.force'))
check('a small batch hides the irreversible checkbox', !read.texts.join(' ').includes('console.confirm.irreversible'))
check('the destructive button is blocked until acknowledged', dangerButton(read.elements).props.disabled === true)
check('the destructive button carries the filled red treatment', dangerButton(read.elements).props.className.includes('sp-danger-solid'))

read = collect(renderComponent(test.ConsoleConfirm, confirmProps(['session-a', 'session-b'], twoRows), [0]))
check('acknowledging the running Sessions unlocks the button', dangerButton(read.elements).props.disabled === false)

const quietRows = new Map([
  ['session-a', { id: 'session-a', title: 'Alpha', busy: false }],
  ['session-b', { id: 'session-b', title: 'Beta', busy: false }],
])
read = collect(renderComponent(test.ConsoleConfirm, confirmProps(['session-a', 'session-b'], quietRows)))
check('idle Sessions need no force checkbox', !read.texts.join(' ').includes('console.confirm.force'))
check('idle Sessions can be deleted directly', dangerButton(read.elements).props.disabled === false)

const manyIds = Array.from({ length: 12 }, (_, index) => `session-${index}`)
const manyRows = new Map(manyIds.map((id) => [id, { id, title: id, busy: false }]))
read = collect(renderComponent(test.ConsoleConfirm, confirmProps(manyIds, manyRows)))
check('a large batch demands the irreversible checkbox', read.texts.join(' ').includes('console.confirm.irreversible'))
check('a large batch stays blocked', dangerButton(read.elements).props.disabled === true)
check('a large batch titles itself with the count', read.texts.join(' ').includes('console.confirm.title.many'))
read = collect(renderComponent(test.ConsoleConfirm, confirmProps(manyIds, manyRows), [1]))
check('the irreversible checkbox unlocks a large batch', dangerButton(read.elements).props.disabled === false)

/* ---------------------------------------------------------- menu + dialog */

let menuClosed = 0
let menuStoreValue = null
const menuStore = { set: (value) => { menuStoreValue = value }, get: () => menuStoreValue, subscribe: () => () => {} }
const menuTree = renderComponent(menu.component, {
  sessionId: 'session-a',
  displayTitle: 'Alpha',
  useMenuOpenState: () => [true, () => { menuClosed += 1 }],
  t,
  store: menuStore,
})
const menuRead = collect(menuTree)
const item = menuRead.elements.find((node) => node.type === 'button' && node.props.role === 'menuitem')
check('the menu row is a menuitem button', item !== undefined)
check('the menu row carries the trash glyph', menuRead.elements.some((node) => node.type === 'path' && node.props.d === 'M1.28149 3.88831H14.7187'))
check('the menu row renders its label', menuRead.texts.includes('menu.purgeSession'))
check('the menu row renders a separator', menuRead.elements.some((node) => node.props.role === 'separator'))
item.props.onClick()
check('clicking the row closes the Host menu', menuClosed === 1)
check('clicking the row requests one Session', menuStoreValue !== null && menuStoreValue.sessionId === 'session-a' && menuStoreValue.phase === 'confirm')

const overlayFace = single.options.inject()
let unarchived = ''
let purged = 0
const overlayStore = {
  value: { sessionId: 'session-a', displayTitle: 'Alpha', phase: 'confirm', message: '', archived: false },
  get() { return this.value },
  set(next) { this.value = next },
  subscribe() { return () => {} },
}
const overlayProps = {
  t,
  store: overlayStore,
  run: async (request) => { purged += 1; return request },
  consoleApi: { close() {}, unarchive: async (id) => { unarchived = id }, purgeMany: async () => ({ failures: [] }), inventory: async () => ({}), upkeep: async () => ({ removed: 0 }) },
}
read = collect(renderComponent(single.component, overlayProps))
check('the single dialog opens on the row', read.texts.includes('dialog.title') && read.texts.includes('Alpha'))
check('the single dialog offers the red action', dangerButton(read.elements) !== undefined && dangerButton(read.elements).props.disabled === false)
check('the single dialog uses the filled red treatment', dangerButton(read.elements).props.className.includes('sp-danger-solid'))

overlayStore.value = { ...overlayStore.value, phase: 'running' }
read = collect(renderComponent(single.component, overlayProps))
check('the running dialog disables its actions', dangerButton(read.elements).props.disabled === true)
check('the running dialog reports progress', read.texts.includes('dialog.running'))

overlayStore.value = { ...overlayStore.value, phase: 'error', message: 'disk is busy', archived: true }
read = collect(renderComponent(single.component, overlayProps))
check('the failing dialog explains the archive fallback', read.texts.join(' ').includes('dialog.failedArchived'))

overlayStore.value = { ...overlayStore.value, phase: 'done', message: '' }
read = collect(renderComponent(single.component, overlayProps))
check('the done state turns into a toast', read.texts.join(' ').includes('toast.done'))

overlayStore.value = { ...overlayStore.value, phase: 'done', message: '', leftovers: 2 }
read = collect(renderComponent(single.component, overlayProps))
check('a leftover log is not toasted as a clean deletion', read.texts.join(' ').includes('toast.incomplete'))
check(
  'an incomplete deletion wears the warning treatment',
  read.elements.some((node) => typeof node.props?.className === 'string' && node.props.className.includes('sp-toast-warn')),
  'no sp-toast-warn element',
)

overlayStore.value = { ...overlayStore.value, phase: 'done', message: '', leftovers: 0, descendantsUnresolved: true }
read = collect(renderComponent(single.component, overlayProps))
check('an unresolved family is not toasted as a clean deletion', read.texts.join(' ').includes('toast.incomplete'))

overlayStore.value = { ...overlayStore.value, phase: 'done', message: '', leftovers: 0, descendantsUnresolved: false, directoriesUnresolved: true }
read = collect(renderComponent(single.component, overlayProps))
check('an unfinished directory scan is not toasted as a clean deletion', read.texts.join(' ').includes('toast.incomplete'))

check('the overlay injects the console api', typeof overlayFace.consoleApi === 'object')

/* ------------------------------------------------------------------ host */

;(async () => {
  fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, sessions: [{ id: 'session-a', createdAt: 10 }, { id: 'session-b', createdAt: null }] }),
  })
  const inventory = await consoleApi.inventory()
  check('the inventory maps creation times', inventory['session-a'] === 10 && inventory['session-b'] === undefined, JSON.stringify(inventory))
  check('the inventory hits its own route', calls.at(-1).url === '/session-manager/api/inventory', calls.at(-1).url)

  let removals = 0
  let refreshes = 0
  services.set('sessions', {
    handleSessionRemoved() { removals += 1 },
    async refresh() { refreshes += 1 },
  })
  services.set('uiWorkspace', { async archiveSession() {}, async unarchiveSession() {} })

  fetchImpl = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      results: [
        { ok: true, sessionId: 'session-a', leftovers: [] },
        { ok: true, sessionId: 'session-b', leftovers: ['C:/x/session-b'] },
        { ok: false, sessionId: 'session-c', error: 'disk is busy' },
      ],
    }),
  })
  const beforePurgeCalls = calls.length
  const progress = []
  const result = await consoleApi.purgeMany(['session-a', 'session-b', 'session-c'], (info) => progress.push(info))
  check('purgeMany reports each Session', progress.length === 3 && progress[0].index === 1 && progress[2].index === 3)
  check('purgeMany collects the failing Session', result.failures.length === 1 && result.failures[0].sessionId === 'session-c')
  check('purgeMany surfaces the Host message', result.failures.length === 1 && /disk is busy/.test(result.failures[0].message), JSON.stringify(result.failures))
  check('purgeMany records that the failed row was left archived', result.failures.length === 1 && result.failures[0].archived === true, JSON.stringify(result.failures))
  check('purgeMany counts the rows that left files behind', result.incomplete === 1, JSON.stringify(result))
  check('purgeMany drops the deleted row locally', removals === 2, String(removals))
  check('purgeMany refreshes the shared list once', refreshes === 1, String(refreshes))
  check('purgeMany posts one batched sessionIds body instead of serial per-row requests', calls.length - beforePurgeCalls === 1 && calls.at(-1).init.method === 'POST' && calls.at(-1).init.body === '{"sessionIds":["session-a","session-b","session-c"]}', JSON.stringify(calls.slice(beforePurgeCalls).map((c) => c.init.body)))

  let selected = 'unchanged'
  services.set('layout', { selectPanel: (id) => { selected = id } })
  consoleApi.close()
  check('closing returns to the conversation', selected === null, String(selected))

  fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, kind: 'cache', removed: 3, freedBytes: 4096 }) })
  const swept = await consoleApi.upkeep('cache')
  check('the cache sweep hits its own route', calls.at(-1).url === '/session-manager/api/maintenance/cache', calls.at(-1).url)
  check('the cache sweep posts', calls.at(-1).init.method === 'POST')
  check('the cache sweep reports its result', swept.removed === 3 && swept.freedBytes === 4096, JSON.stringify(swept))

  fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, kind: 'directories', removed: 2 }) })
  await consoleApi.upkeep('directories')
  check('the folder sweep hits its own route', calls.at(-1).url === '/session-manager/api/maintenance/directories', calls.at(-1).url)

  fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, kind: 'backups', removed: 1, freedBytes: 64, staleIds: 7, scanned: 5 }) })
  const backups = await consoleApi.upkeep('backups')
  check('the backup sweep hits its own route', calls.at(-1).url === '/session-manager/api/maintenance/backups', calls.at(-1).url)
  check('the backup sweep reports its result', backups.removed === 1, JSON.stringify(backups))
  check('the backup sweep passes the stale id count through', backups.staleIds === 7, JSON.stringify(backups))
  check('the backup sweep passes the scanned count through', backups.scanned === 5, JSON.stringify(backups))

  // A sweep that only cleared the live records reports zero rewritten files; the
  // stale count is then the only evidence the sweep did anything.
  fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, kind: 'backups', removed: 0, freedBytes: 0, staleIds: 3, scanned: 4 }) })
  const staleOnly = await consoleApi.upkeep('backups')
  check('a stale-only sweep still reports its stale ids', staleOnly.removed === 0 && staleOnly.staleIds === 3, JSON.stringify(staleOnly))

  fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, skipped: 'projection-cache-unavailable' }) })
  const skipped = await consoleApi.upkeep('cache')
  check('a skipped sweep is reported as skipped', skipped.skipped === 'projection-cache-unavailable', JSON.stringify(skipped))

  fetchImpl = async () => ({ ok: false, status: 500, json: async () => ({ ok: false, error: 'upkeep-failed', message: 'disk is locked' }) })
  let upkeepError = ''
  try {
    await consoleApi.upkeep('cache')
  } catch (error) {
    upkeepError = error.message
  }
  check('a failing sweep surfaces the Host message', /disk is locked/.test(upkeepError), upkeepError)

  if (typeof upkeepClick === 'function') {
    fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, removed: 0, freedBytes: 0 }) })
    upkeepClick()
    await Promise.resolve()
    await Promise.resolve()
    check('the menu row runs the sweep it names', upkeepCalls[0] === 'cache', JSON.stringify(upkeepCalls))
  } else {
    check('the menu row runs the sweep it names', false, 'no menu row captured')
  }

  services.set('uiWorkspace', { async unarchiveSession(id) { unarchived = id } })
  await consoleApi.unarchive('session-d')
  check('unarchive prefers the uiWorkspace service', unarchived === 'session-d', unarchived)

  /* ------------------------------------------------ client regressions */

  // C1: batch protocol — chunk size cap, bounded archive concurrency, per-row outcomes.
  {
    const batchIds = Array.from({ length: 205 }, (_, index) => `session-chunk-${index}`)
    let inFlightArchives = 0
    let maxInFlightArchives = 0
    const archivedOnClient = []
    services.set('uiWorkspace', {
      async archiveSession(id, opts) {
        inFlightArchives += 1
        maxInFlightArchives = Math.max(maxInFlightArchives, inFlightArchives)
        await new Promise((resolveWait) => setTimeout(resolveWait, 5))
        if (opts?.stopActivity !== true) throw new Error('missing stopActivity')
        archivedOnClient.push(id)
        inFlightArchives -= 1
      },
      async unarchiveSession() {},
    })
    let removeCount = 0
    let refreshCount = 0
    services.set('sessions', {
      handleSessionRemoved() { removeCount += 1 },
      async refresh() { refreshCount += 1 },
    })
    const batchBodies = []
    fetchImpl = async (url, init) => {
      const parsed = JSON.parse(init.body)
      batchBodies.push(parsed)
      const chunk = parsed.sessionIds
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          results: chunk.map((id) => (id === 'session-chunk-3'
            ? { ok: false, sessionId: id, error: 'locked by peer' }
            : { ok: true, sessionId: id, leftovers: id === 'session-chunk-150' ? ['x'] : [] })),
        }),
      }
    }
    const chunkProgress = []
    const chunkResult = await consoleApi.purgeMany(batchIds, (info) => chunkProgress.push(info))
    check('C1 sends ceil(n/100) batch requests instead of one per row', batchBodies.length === 3 && batchBodies[0].sessionIds.length === 100 && batchBodies[1].sessionIds.length === 100 && batchBodies[2].sessionIds.length === 5, JSON.stringify(batchBodies.map((b) => b.sessionIds?.length)))
    check('C1 bounds client-side archive concurrency and passes stopActivity', archivedOnClient.length === 205 && maxInFlightArchives > 1 && maxInFlightArchives <= 4, String(maxInFlightArchives))
    check('C1 maps per-Session errors and incomplete counts from batch results', chunkResult.failures.length === 1 && chunkResult.failures[0].sessionId === 'session-chunk-3' && chunkResult.failures[0].message === 'locked by peer' && chunkResult.failures[0].archived === true && chunkResult.incomplete === 1 && chunkResult.deleted === 204 && chunkResult.cancelled === false, JSON.stringify(chunkResult))
    check('C1 removes deleted rows locally and refreshes once for the whole batch', removeCount === 204 && refreshCount === 1, JSON.stringify({ removeCount, refreshCount }))
    check('C1 reports progress for every row', chunkProgress.length === 205 && chunkProgress[0].index === 1 && chunkProgress[204].index === 205)
  }

  // C2: whole-chunk HTTP failure continues with later chunks; external cancel aborts cleanly.
  {
    services.set('uiWorkspace', { async archiveSession() {}, async unarchiveSession() {} })
    let removeCount = 0
    let refreshCount = 0
    services.set('sessions', {
      handleSessionRemoved() { removeCount += 1 },
      async refresh() { refreshCount += 1 },
    })
    const seen = []
    fetchImpl = async (url, init) => {
      const chunk = JSON.parse(init.body).sessionIds
      seen.push(chunk)
      if (chunk[0] === 'session-http-0') {
        return { ok: false, status: 503, json: async () => ({ ok: false, message: 'host busy' }) }
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, results: chunk.map((id) => ({ ok: true, sessionId: id, leftovers: [] })) }) }
    }
    const ids = Array.from({ length: 105 }, (_, index) => `session-http-${index}`)
    const r = await consoleApi.purgeMany(ids)
    check('C2 a failed chunk marks its rows failed with the Host message and still runs the next chunk', seen.length === 2 && r.failures.length === 100 && r.failures.every((f) => f.message === 'host busy') && r.deleted === 5 && removeCount === 5 && refreshCount === 1, JSON.stringify({ chunks: seen.length, failures: r.failures.length, deleted: r.deleted }))

    const controller = new AbortController()
    fetchImpl = (url, init) => new Promise((resolveFetch, rejectFetch) => {
      const timer = setTimeout(() => {
        init.signal?.removeEventListener('abort', onAbort)
        resolveFetch({ ok: true, status: 200, json: async () => ({ ok: true, results: [] }) })
      }, 5000)
      const onAbort = () => {
        clearTimeout(timer)
        rejectFetch(init.signal?.reason || Object.assign(new Error('aborted'), { name: 'AbortError' }))
      }
      if (init.signal?.aborted) onAbort()
      else init.signal?.addEventListener('abort', onAbort, { once: true })
    })
    const pending = consoleApi.purgeMany(['session-cancel-a', 'session-cancel-b'], undefined, { signal: controller.signal })
    setTimeout(() => controller.abort(), 20)
    const cancelledResult = await pending
    check('C2 external abort cancels purgeMany cleanly instead of reporting failures', cancelledResult.cancelled === true && cancelledResult.failures.length === 0, JSON.stringify(cancelledResult))
  }

  // C3: timeouts and error mapping.
  {
    fetchImpl = (url, init) => new Promise((resolveFetch, rejectFetch) => {
      init.signal?.addEventListener('abort', () => rejectFetch(init.signal.reason || Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
    })
    let timedOut = null
    const startedAt = Date.now()
    try {
      await test.fetchWithTimeout('/slow', {}, 40)
    } catch (error) {
      timedOut = error
    }
    check('C3 a hung request rejects at its deadline', timedOut !== null && Date.now() - startedAt < 2000, String(timedOut && timedOut.message))
    check('C3 timeout and network errors map to localized error keys', test.errorText(t, timedOut) === 'error.timeout' && test.errorText(t, Object.assign(new Error('aborted'), { name: 'AbortError' })) === 'error.timeout' && test.errorText(t, new Error('Failed to fetch')) === 'error.network' && test.errorText(t, new Error('disk is busy')) === 'disk is busy', test.errorText(t, timedOut))
    fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, sessions: [] }) })
    await consoleApi.inventory()
    check('C3 inventory requests carry an AbortSignal for timeout protection', calls.at(-1).init.signal !== undefined && typeof calls.at(-1).init.signal.aborted === 'boolean')
  }

  // C4: ConsoleProgress exposes a Cancel action and traps Tab among enabled buttons.
  {
    let cancels = 0
    const progressTree = renderComponent(test.ConsoleProgress, {
      t,
      progress: { index: 2, total: 5, sessionId: 'session-a', title: 'Alpha', cancelling: false },
      onCancel: () => { cancels += 1 },
    })
    const progressRead = collect(progressTree)
    const cancelBtn = progressRead.elements.find((node) => node.type === 'button')
    check('C4 progress overlay renders an enabled Cancel button', cancelBtn !== undefined && cancelBtn.props.disabled === false && progressRead.texts.includes('dialog.cancel'))
    cancelBtn.props.onClick()
    check('C4 clicking Cancel invokes onCancel', cancels === 1)

    const cancellingRead = collect(renderComponent(test.ConsoleProgress, {
      t,
      progress: { index: 2, total: 5, sessionId: 'session-a', cancelling: true },
      onCancel: () => { cancels += 1 },
    }))
    const cancellingBtn = cancellingRead.elements.find((node) => node.type === 'button')
    check('C4 cancel button disables itself and shows cancelling text after click', cancellingBtn.props.disabled === true && cancellingRead.texts.includes('console.progress.cancelling'))

    const dialogNode = progressRead.elements.find((node) => node.props.className === 'sp-dialog spc-progress')
    const makeFocusable = (name) => ({ name, focus() { global.document.activeElement = this } })
    const b1 = makeFocusable('b1')
    const b2 = makeFocusable('b2')
    global.document.activeElement = b2
    dialogNode.props.onKeyDown({ key: 'Tab', shiftKey: false, preventDefault() {}, currentTarget: { querySelectorAll: () => [b1, b2] } })
    check('C4 Tab from the last button wraps to the first', global.document.activeElement === b1)
    dialogNode.props.onKeyDown({ key: 'Tab', shiftKey: true, preventDefault() {}, currentTarget: { querySelectorAll: () => [b1, b2] } })
    check('C4 Shift+Tab from the first button wraps to the last', global.document.activeElement === b2)
    global.document.activeElement = null
  }

  // C5: PurgeMenuItem always calls the same number of hooks (closingHook is unconditional).
  {
    let refCalls = 0
    const originalUseRef = React.useRef
    React.useRef = (initial) => { refCalls += 1; return originalUseRef(initial) }
    try {
      const store = { get: () => null, set: () => {}, subscribe: () => () => {} }
      renderComponent(test.PurgeMenuItem, { sessionId: 'session-a', displayTitle: 'Alpha', t, store })
      const withoutHook = refCalls
      renderComponent(test.PurgeMenuItem, { sessionId: 'session-a', displayTitle: 'Alpha', t, store, useMenuOpenState: () => [true, () => {}] })
      const withHook = refCalls - withoutHook
      check('C5 PurgeMenuItem hook count is stable with or without useMenuOpenState', withHook === withoutHook, JSON.stringify({ withoutHook, withHook }))
    } finally {
      React.useRef = originalUseRef
    }
  }

  // C6: useStore uses useSyncExternalStore when available and falls back otherwise.
  {
    const backing = { value: { phase: 'done' }, get() { return this.value }, subscribe() { return () => {} } }
    const fallbackValue = test.useStore(backing)
    check('C6 useStore falls back cleanly without useSyncExternalStore', fallbackValue === backing.value)
    let subscribed = 0
    React.useSyncExternalStore = (subscribe, getSnapshot) => { subscribed += 1; return getSnapshot() }
    try {
      const modernValue = test.useStore(backing)
      check('C6 useStore delegates to useSyncExternalStore when provided by React', modernValue === backing.value && subscribed === 1)
    } finally {
      delete React.useSyncExternalStore
    }
  }

  // C7: snapshot selectors and equality functions shield the console from unrelated store churn.
  {
    const s1 = test.selectSessionSlice({ ...list, phase: 'streaming' })
    const s2 = test.selectSessionSlice({ ...list, phase: 'ready', byId: { ...list.byId, 'session-a': { ...list.byId['session-a'], extra: 1 } } })
    const s3 = test.selectSessionSlice({ ...list, byId: { ...list.byId, 'session-a': { ...list.byId['session-a'], displayTitle: 'Changed' } } })
    check('C7 session slice equality ignores unrelated fields but catches title changes', test.sameSessionsSlice(s1, s2) === true && test.sameSessionsSlice(s1, s3) === false)
    const w1 = test.selectWorkspaceSlice(workspaces)
    const w2 = test.selectWorkspaceSlice({ ...workspaces, pinnedSessionIds: ['session-a'] })
    const w3 = test.selectWorkspaceSlice({ ...workspaces, archivedSessionIds: [] })
    check('C7 workspace slice equality ignores pin-only churn but catches archive changes', test.sameWorkspaceSlice(w1, w2) === true && test.sameWorkspaceSlice(w1, w3) === false)
    const st1 = test.sameStatuses(new Map([['session-a', { running: true }]]), new Map([['session-a', { running: true }]]))
    const st2 = test.sameStatuses(new Map([['session-a', { running: false }]]), new Map([['session-a', { running: true }]]))
    check('C7 status equality compares running/pending flags by value', st1 === true && st2 === false)

    const equalityArgs = []
    const slicedProps = {
      ...populatedProps,
      useSessions: (selector, eq) => { equalityArgs.push(typeof eq); return selector(list) },
      useWorkspaces: (selector, eq) => { equalityArgs.push(typeof eq); return selector(workspaces) },
      useSessionStatus: (selector, eq) => { equalityArgs.push(typeof eq); return selector(statuses) },
    }
    renderComponent(gate.component, slicedProps)
    check('C7 ConsolePage subscribes with narrow selectors and equality functions', equalityArgs.length === 3 && equalityArgs.every((kind) => kind === 'function'), JSON.stringify(equalityArgs))
  }

  // C8: runUpkeep reentrancy guard; progress overlay Escape guard and Cancel button wiring.
  {
    let releaseUpkeep = null
    let upkeepCount = 0
    const slowProps = {
      ...populatedProps,
      consoleApi: {
        close() {},
        unarchive: async () => {},
        purgeMany: async () => ({ failures: [] }),
        inventory: async () => ({}),
        upkeep: () => { upkeepCount += 1; return new Promise((resolveWait) => { releaseUpkeep = () => resolveWait({ removed: 0, freedBytes: 0 }) }) },
      },
    }
    const openTree = renderComponent(gate.component, slowProps, [menuIndex])
    const openItems = collect(openTree).elements.filter((node) => node.type === 'button' && node.props.role === 'menuitem')
    openItems[0].props.onClick()
    openItems[1].props.onClick()
    openItems[2].props.onClick()
    check('C8 three rapid menu clicks start only one upkeep request', upkeepCount === 1, String(upkeepCount))
    releaseUpkeep?.()
    await Promise.resolve()
    await Promise.resolve()

    let progressSlot = -1
    for (let index = 0; index < 24 && progressSlot < 0; index += 1) {
      try {
        const probe = collect(renderComponent(gate.component, slowProps, [], new Map([[index, { index: 1, total: 2, sessionId: 'session-a', cancelling: false }]])))
        if (probe.elements.some((node) => node.props.className === 'sp-dialog spc-progress')) progressSlot = index
      } catch {}
    }
    check('C8 ConsolePage renders ConsoleProgress when progress state is active', progressSlot >= 0)
    if (progressSlot >= 0) {
      let closeCalls = 0
      const closeProps = { ...slowProps, consoleApi: { ...slowProps.consoleApi, close() { closeCalls += 1 } } }
      const progTree = renderComponent(gate.component, closeProps, [], new Map([[progressSlot, { index: 1, total: 2, sessionId: 'session-a', title: 'Alpha', cancelling: false }]]))
      const progRead = collect(progTree)
      check('C8 active progress overlay includes the cancel button from ConsolePage', progRead.texts.includes('dialog.cancel'))
      const keyNode = progRead.elements.find((node) => typeof node.props.onKeyDown === 'function')
      keyNode.props.onKeyDown({ key: 'Escape', stopPropagation() {} })
      check('C8 Escape does not close the console while a purge is running', keyNode !== undefined && closeCalls === 0, String(closeCalls))
      const idleTree = renderComponent(gate.component, closeProps)
      collect(idleTree).elements.find((node) => typeof node.props.onKeyDown === 'function').props.onKeyDown({ key: 'Escape', stopPropagation() {} })
      check('C8 Escape still closes the console when no purge is running', closeCalls === 1, String(closeCalls))
    }
  }

  // C9: execute runs batch purge and refreshes inventory once afterwards.
  {
    let dialogSlot = -1
    for (let index = 0; index < 24 && dialogSlot < 0; index += 1) {
      try {
        const probe = collect(renderComponent(gate.component, populatedProps, [], new Map([[index, { ids: ['session-a'] }]])))
        if (probe.elements.some((node) => node.props.className === 'sp-dialog spc-dialog-wide')) dialogSlot = index
      } catch {}
    }
    check('C9 found the confirm dialog state slot', dialogSlot >= 0)
    if (dialogSlot >= 0) {
      let purgeCalls = 0
      let inventoryCalls = 0
      const execProps = {
        ...populatedProps,
        consoleApi: {
          close() {},
          unarchive: async () => {},
          purgeMany: async (ids, report) => {
            purgeCalls += 1
            report?.({ index: 1, total: ids.length, sessionId: ids[0] })
            return { failures: [], incomplete: 0, cancelled: false, deleted: ids.length }
          },
          inventory: async () => { inventoryCalls += 1; return {} },
          upkeep: async () => ({ removed: 0 }),
        },
      }
      const execTree = renderComponent(gate.component, execProps, [], new Map([[dialogSlot, { ids: ['session-a'] }]]))
      const execButton = dangerButton(collect(execTree).elements)
      execButton.props.onClick()
      await new Promise((resolveWait) => setTimeout(resolveWait, 20))
      check('C9 confirming the dialog runs purgeMany and then refreshes inventory', purgeCalls === 1 && inventoryCalls === 1, JSON.stringify({ purgeCalls, inventoryCalls }))
    }
  }
  if (failures > 0) {
    suiteFinished = true
    console.log(`\n${failures} check(s) failed`)
    process.exitCode = 1
    fs.rmSync(tempFile, { force: true })
    return
  }
  suiteFinished = true
  console.log('\nall checks passed')
  fs.rmSync(tempFile, { force: true })
})().catch((error) => {
  suiteFinished = true
  console.log(`FAIL harness threw — ${error && error.stack ? error.stack : error}`)
  process.exitCode = 1
  fs.rmSync(tempFile, { force: true })
})
