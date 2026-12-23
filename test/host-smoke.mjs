/**
 * Smoke test for dsh-session-manager's Host half.
 *
 * Loads the real `lib/index.js` with a fake Cordis context, a fake webServer and
 * a throw-away DSH_HOME, then drives the five HTTP handlers the browser half
 * calls. Checks the request fence, the id validation, the purge order, that the
 * targeted Session and its sub-agent descendants are removed while a sibling is
 * kept, that the flush runs before the unlink, and that all three housekeeping
 * sweeps leave live Sessions and their records alone.
 *
 * Run: node test/host-smoke.mjs
 */

import { mkdtemp, mkdir, readFile, writeFile, rm, symlink, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HOST = fileURLToPath(new URL('../lib/index.js', import.meta.url))

let failures = 0
function check(label, condition, detail) {
  if (condition) {
    console.log(`ok   ${label}`)
    return
  }
  failures += 1
  console.log(`FAIL ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

/* ------------------------------------------------------------------ fakes */

function makeRequest({ method = 'POST', headers = {}, body = '', chunks = null, onPull = null } = {}) {
  return {
    method,
    headers,
    async *[Symbol.asyncIterator]() {
      if (chunks !== null) {
        for (const chunk of chunks) {
          if (onPull) onPull()
          yield chunk
        }
        return
      }
      if (body !== '') yield Buffer.from(body, 'utf8')
    },
  }
}

function makeResponse() {
  const response = { status: 0, headers: {}, body: '', writableEnded: false }
  response.writeHead = (status, headers) => {
    response.status = status
    response.headers = headers ?? {}
  }
  response.end = (chunk) => {
    response.body = typeof chunk === 'string' ? chunk : ''
    response.writableEnded = true
  }
  return response
}

const routes = new Map()
const services = new Map()
const effects = []

const ctx = {
  effect(fn, label) {
    effects.push(label)
    const dispose = fn()
    return typeof dispose === 'function' ? dispose : () => {}
  },
  get(key) {
    return services.get(key)
  },
  webServer: {
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  },
  waterfall: async () => [],
}

/* ------------------------------------------------------------- DSH_HOME    */

// One disposable DSH_HOME: sessions/ next to storages/, exactly like the real one.
const base = await mkdtemp(join(tmpdir(), 'sp-host-'))
const root = join(base, 'sessions')
const project = join(root, '--D-Develop-demo--')
const target = join(project, 'session-manager-test')
const child = join(project, 'session-manager-child')
const grandchild = join(project, 'session-manager-grandchild')
const unrelated = join(project, 'session-unrelated')
const kept = join(project, 'session-keep-test')
const emptyProject = join(root, '--D-Develop-empty--')
const cacheDir = join(base, 'storages', 'session_projcache', 'sessions')
const storagesDir = join(base, 'storages')
await mkdir(target, { recursive: true })
await mkdir(child, { recursive: true })
await mkdir(grandchild, { recursive: true })
await mkdir(unrelated, { recursive: true })
await mkdir(kept, { recursive: true })
await mkdir(emptyProject, { recursive: true })
const fork = join(project, 'session-manager-fork')
await mkdir(fork, { recursive: true })
await mkdir(cacheDir, { recursive: true })
await writeFile(join(target, 'session.v4.jsonl.zstd'), 'log')
await writeFile(join(child, 'session.v4.jsonl.zstd'), 'log')
await writeFile(join(grandchild, 'session.v4.jsonl.zstd'), 'log')
await writeFile(join(unrelated, 'session.v4.jsonl.zstd'), 'log')
await writeFile(join(kept, 'session.v4.jsonl.zstd'), 'log')
await writeFile(join(fork, 'session.v4.jsonl.zstd'), 'log')
await writeFile(join(cacheDir, 'session-manager-test.json'), '{"rows":[]}')
await writeFile(join(cacheDir, 'session-manager-child.json'), '{"rows":[]}')
await writeFile(join(cacheDir, 'session-orphan-one.json'), 'x'.repeat(100))
await writeFile(join(cacheDir, 'session-orphan-two.json'), 'y'.repeat(50))
await writeFile(join(cacheDir, 'session-keep-test.json'), '{"rows":[]}')
// Per-record backups left by the storage layer: one names the Session that is
// about to be deleted, one names a Session that must survive.
await writeFile(join(cacheDir, 'session-manager-test.json.bak.202601010000'), '{"rows":["old"]}')
await writeFile(join(cacheDir, 'session-manager-fork.json.bak.202601010000'), '{"rows":["old"]}')
// Third-party plugin caches that also keep Session ids.
await mkdir(join(storagesDir, 'dsh-context'), { recursive: true })
await writeFile(join(storagesDir, 'dsh-context', 'overview-cache.v1.json'), JSON.stringify({
  sessions: [
    { session: { id: 'session-manager-test', title: 'target' }, identity: { path: 'a' } },
    { session: { id: 'session-keep-test', title: 'keep' }, identity: { path: 'b' } },
  ],
}, null, 2))
await mkdir(join(base, 'dsh-claude-style'), { recursive: true })
await writeFile(join(base, 'dsh-claude-style', 'usage.json'), JSON.stringify({
  sessions: { 'session-manager-test': { turns: 1 }, 'session-keep-test': { turns: 2 } },
}, null, 2))

// Two storage backups, one naming a Session that is about to be deleted and one
// naming only live Sessions. Only the first may be rewritten.
const staleBackup = join(storagesDir, 'workspace.json.bak-1000')
const liveBackup = join(storagesDir, 'workspace.json.bak-2000')
await writeFile(staleBackup, JSON.stringify({
  global: { archivedSessionIds: ['session-manager-test', 'session-keep-test', 'session-gone-forever'] },
  tables: { workspaces: { w1: { sessionIds: ['session-manager-test', 'session-keep-test'] } } },
}, null, 2))
await writeFile(liveBackup, JSON.stringify({
  global: { archivedSessionIds: ['session-keep-test'] },
}, null, 2))

const detached = []
const registryCalls = []
const workspaces = [
  { sessionIds: ['session-manager-test', 'session-keep-test'], detachSession: async (id) => { detached.push(`first:${id}`) } },
  { sessionIds: ['session-keep-test'], detachSession: async (id) => { detached.push(`second:${id}`) } },
]
// The registry's global archive and pin sets: the sweep must drop ids the Host no
// longer knows and leave live ones alone.
const archivedIds = ['session-keep-test', 'session-gone-forever']
const pinnedIds = ['session-gone-forever']
services.set('workspaceRegistry', {
  list: () => workspaces,
  get archivedSessionIds() { return archivedIds },
  get pinnedSessionIds() { return pinnedIds },
  async stopSessionActivity(id) { registryCalls.push(`stop:${id}`) },
  async unarchiveSession(id) {
    registryCalls.push(`unarchive:${id}`)
    const at = archivedIds.indexOf(id)
    if (at === -1) return
    archivedIds.splice(at, 1)
  },
  async unpinSession(id) {
    registryCalls.push(`unpin:${id}`)
    const at = pinnedIds.indexOf(id)
    if (at === -1) return
    pinnedIds.splice(at, 1)
  },
})

let flushed = 0
services.set('sessionPersistence', {
  root,
  async flush() { flushed += 1 },
  // The raw persistence listing: always answers, even when the merged view cannot.
  async list() { return headers.map((header) => ({ header })) },
})

// The live Session registry: detaching an entry removes it from the store, which
// is what makes the id unknown to the Host from then on.
const released = []
const liveStore = new Map()
for (const id of ['session-manager-test', 'session-manager-child']) {
  liveStore.set(id, { detach: () => { released.push(id); liveStore.delete(id) } })
}
services.set('sessions', { store: liveStore })

// The projection cache is a storage table: keys() lists records, delete() drops one.
const cacheRecords = new Set([
  'session-manager-test',
  'session-manager-child',
  'session-orphan-one',
  'session-orphan-two',
  'session-keep-test',
])
const cacheDeletes = []
const cacheTable = {
  keys: () => cacheRecords.keys(),
  async delete(id) {
    cacheDeletes.push(id)
    if (!cacheRecords.has(id)) return false
    cacheRecords.delete(id)
    return true
  },
}
services.set('sessionProjectionCache', { table: cacheTable })

// parent → child edges the Host derives from each child's own header.
const headers = [
  { id: 'session-manager-test', createdAt: 1 },
  { id: 'session-manager-child', createdAt: 2, parentSession: 'session-manager-test', origin: 'subagent' },
  { id: 'session-manager-grandchild', createdAt: 3, parentSession: 'session-manager-child', origin: 'subagent' },
  { id: 'session-unrelated', createdAt: 4, parentSession: 'session-other', origin: 'subagent' },
  { id: 'session-keep-test', createdAt: 5 },
  // A fork records the source id as `parentSession` but has no `origin`: it is a
  // first-class Session, not a sub-agent, and must never be deleted with its source.
  { id: 'session-manager-fork', createdAt: 6, parentSession: 'session-manager-test', isSeeded: true },
]
services.set('sessionQuery', {
  async listSessions() {
    return [
      ...headers.map((header) => ({ header, live: false })),
      { record: 'not a header' },
    ]
  },
})

/* ------------------------------------------------------------------- load */

const host = await import(pathToFileURL(HOST).href)
check('host exports a name', host.name === 'session-manager')
check('host declares the webServer dependency', Array.isArray(host.inject) && host.inject.includes('webServer'))

host.apply(ctx)

const PURGE = '/session-manager/api/purge'
const INVENTORY = '/session-manager/api/inventory'
const CACHE_UPKEEP = '/session-manager/api/maintenance/cache'
const DIRECTORY_UPKEEP = '/session-manager/api/maintenance/directories'
const BACKUP_UPKEEP = '/session-manager/api/maintenance/backups'

check(
  'the host registers all five routes',
  routes.has(PURGE) && routes.has(INVENTORY) && routes.has(CACHE_UPKEEP) && routes.has(DIRECTORY_UPKEEP) && routes.has(BACKUP_UPKEEP),
  [...routes.keys()].join(', '),
)
check('every registration is a managed effect', effects.length === 5, String(effects.length))

const purge = routes.get(PURGE)
const inventory = routes.get(INVENTORY)
const cacheUpkeep = routes.get(CACHE_UPKEEP)
const directoryUpkeep = routes.get(DIRECTORY_UPKEEP)
const backupUpkeep = routes.get(BACKUP_UPKEEP)

async function call(route, request) {
  const response = makeResponse()
  await route.handler(request, response)
  return { response, payload: response.body === '' ? undefined : JSON.parse(response.body) }
}

/* -------------------------------------------------------------- inventory */

let result = await call(inventory, makeRequest({ method: 'GET' }))
check('the inventory route answers GET', result.response.status === 200 && result.payload.ok === true)
check('the inventory route maps headers', result.payload.sessions.length === 6, JSON.stringify(result.payload.sessions))
check('the inventory route keeps creation times', result.payload.sessions[0].createdAt === 1)
check('the inventory route reports parent and origin', result.payload.sessions[1].parentId === 'session-manager-test' && result.payload.sessions[1].origin === 'subagent')
check('the inventory route keeps a fork as a top-level Session', result.payload.sessions[5].parentId === 'session-manager-test' && result.payload.sessions[5].origin === null)

result = await call(inventory, makeRequest({ method: 'POST' }))
check('the inventory route refuses POST', result.response.status === 405 && result.response.headers.allow === 'GET')

/* ------------------------------------------------------------------ fence */

services.set('connection', { requestRejection: () => 401 })
result = await call(purge, makeRequest({ body: JSON.stringify({ sessionId: 'session-manager-test' }) }))
check('the request fence runs before the body', result.response.status === 401 && result.payload.error === 'refused', String(result.response.status))
result = await call(cacheUpkeep, makeRequest({ body: '{}' }))
check('the fence also guards housekeeping', result.response.status === 401 && result.payload.error === 'refused', String(result.response.status))
result = await call(backupUpkeep, makeRequest({ body: '{}' }))
check('the fence also guards the backup sweep', result.response.status === 401 && result.payload.error === 'refused', String(result.response.status))
services.delete('connection')

result = await call(purge, makeRequest({ body: '{}', headers: { 'sec-fetch-site': 'cross-site' } }))
check('a cross-site request is refused', result.response.status === 403, String(result.response.status))

result = await call(purge, makeRequest({ body: '{}', headers: { origin: 'http://evil.example', host: '127.0.0.1:60368' } }))
check('a foreign origin is refused', result.response.status === 403, String(result.response.status))

result = await call(purge, makeRequest({ body: '{}', headers: { origin: 'http://127.0.0.1:60368', host: '127.0.0.1:60368' } }))
check('a same-origin request passes the fence', result.response.status === 400, String(result.response.status))

result = await call(purge, makeRequest({ body: '{}', headers: { origin: 'http://127.0.0.1', host: '127.0.0.1:60368' } }))
check('a loopback origin without a port passes the fence', result.response.status === 400, String(result.response.status))

/* ------------------------------------------------------------- validation */

result = await call(purge, makeRequest({ method: 'GET' }))
check('the purge route refuses GET', result.response.status === 405 && result.response.headers.allow === 'POST')

result = await call(purge, makeRequest({ body: 'not json' }))
check('a broken body is a 400', result.response.status === 400 && result.payload.error === 'invalid-request')

result = await call(purge, makeRequest({ body: JSON.stringify({ sessionId: '../escape' }) }))
check('a traversal-shaped id is refused', result.response.status === 400 && result.payload.error === 'invalid-session-id')

/* ----------------------------------------------------------------- purge */

// A child that somehow got archived and a grandchild that got pinned: deleting the
// ancestor must clear those too, or the ids would be invisible to both the list
// and the sweep that follows.
archivedIds.push('session-manager-child')
pinnedIds.push('session-manager-grandchild')

result = await call(purge, makeRequest({ body: JSON.stringify({ sessionId: 'session-manager-test' }) }))
check('the purge answers 200', result.response.status === 200 && result.payload.ok === true, JSON.stringify(result.payload))
check('the purge stops activity first', registryCalls[0] === 'stop:session-manager-test', JSON.stringify(registryCalls))
check('the purge stops activity for the descendants too', registryCalls.includes('stop:session-manager-child') && registryCalls.includes('stop:session-manager-grandchild'))
check('the purge drops only the workspaces that listed the Session', detached.length === 1 && detached[0] === 'first:session-manager-test' && result.payload.workspaces === 1, JSON.stringify({ detached, workspaces: result.payload.workspaces }))
check('the purge clears archive and pin ids', registryCalls.includes('unarchive:session-manager-test') && registryCalls.includes('unpin:session-manager-test'))
check(
  'the purge clears the archive and pin sets of the whole family',
  !archivedIds.includes('session-manager-child') && !pinnedIds.includes('session-manager-grandchild'),
  JSON.stringify({ archivedIds, pinnedIds }),
)
check('the purge releases every live Session in the family', released.sort().join(',') === 'session-manager-child,session-manager-test', released.join(','))
check('the purge flushes persistence before unlinking', flushed === 1, String(flushed))
check('the purge counts the descendants it followed', result.payload.descendants === 2, String(result.payload.descendants))
check('a resolved family is not reported as unresolved', result.payload.descendantsUnresolved === false, JSON.stringify(result.payload))
check(
  'the purge deletes the projection cache of the whole family',
  cacheDeletes.slice().sort().join(',') === 'session-manager-child,session-manager-grandchild,session-manager-test',
  cacheDeletes.join(','),
)
check(
  'the purge removed the Session and its descendants',
  !existsSync(target) && !existsSync(child) && !existsSync(grandchild),
)
check('the purge kept the unrelated sibling logs', existsSync(kept) && existsSync(unrelated))
check('the purge reports three removed directories', Array.isArray(result.payload.directories) && result.payload.directories.length === 3, JSON.stringify(result.payload.directories))
check('a clean purge reports no leftovers', Array.isArray(result.payload.leftovers) && result.payload.leftovers.length === 0)
check('the purge keeps a forked Session alive', existsSync(fork), 'fork directory was deleted')
check('the purge removes the dead per-record backup', !existsSync(join(cacheDir, 'session-manager-test.json.bak.202601010000')))
check('the purge keeps the live per-record backup', existsSync(join(cacheDir, 'session-manager-fork.json.bak.202601010000')))
check('the purge reports the per-record backups it removed', result.payload.backupsRemoved === 1, JSON.stringify(result.payload))
const overview = JSON.parse(await readFile(join(storagesDir, 'dsh-context', 'overview-cache.v1.json'), 'utf8'))
check('the purge scrubs a third-party cache entry', overview.sessions.length === 1 && overview.sessions[0].session.id === 'session-keep-test', JSON.stringify(overview))
const usage = JSON.parse(await readFile(join(base, 'dsh-claude-style', 'usage.json'), 'utf8'))
check('the purge scrubs a third-party usage ledger', usage.sessions['session-manager-test'] === undefined && usage.sessions['session-keep-test'] !== undefined, JSON.stringify(usage))

// A second purge of the same Session stays harmless.
result = await call(purge, makeRequest({ body: JSON.stringify({ sessionId: 'session-manager-test' }) }))
check('a repeated purge stays harmless', result.response.status === 200 && result.payload.directories.length === 0)

/* ------------------------------------------------------------- housekeeping */

result = await call(cacheUpkeep, makeRequest({ method: 'GET' }))
check('cache housekeeping refuses GET', result.response.status === 405 && result.response.headers.allow === 'POST', String(result.response.status))

const deletesBeforeUpkeep = cacheDeletes.length
result = await call(cacheUpkeep, makeRequest({ body: '{}' }))
check('cache housekeeping answers 200', result.response.status === 200 && result.payload.ok === true, JSON.stringify(result.payload))
check('cache housekeeping drops exactly the orphaned records', result.payload.removed === 2, JSON.stringify(result.payload))
check('cache housekeeping reports the freed bytes', result.payload.freedBytes === 150, JSON.stringify(result.payload))
check(
  'cache housekeeping keeps the live Session records',
  cacheRecords.has('session-keep-test') && !cacheRecords.has('session-orphan-one') && !cacheRecords.has('session-orphan-two'),
  [...cacheRecords].join(', '),
)
check(
  'cache housekeeping only deletes orphaned ids',
  cacheDeletes.slice(deletesBeforeUpkeep).sort().join(',') === 'session-orphan-one,session-orphan-two',
  cacheDeletes.join(', '),
)

result = await call(directoryUpkeep, makeRequest({ body: '{}' }))
check('folder housekeeping answers 200', result.response.status === 200 && result.payload.ok === true, JSON.stringify(result.payload))
check('folder housekeeping removes only the empty project folder', result.payload.removed === 1, JSON.stringify(result.payload))
check('folder housekeeping kept the project folder that still holds a Session', existsSync(kept) && !existsSync(emptyProject))

result = await call(backupUpkeep, makeRequest({ body: '{}' }))
check('backup housekeeping answers 200', result.response.status === 200 && result.payload.ok === true, JSON.stringify(result.payload))
check('backup housekeeping rewrites only the backup naming a dead Session', result.payload.removed === 1, JSON.stringify(result.payload))
check(
  'backup housekeeping counts a dead id once even when it sits in both sets',
  result.payload.staleIds === 1,
  JSON.stringify(result.payload),
)
check(
  'backup housekeeping empties the dead ids out of the archive set',
  archivedIds.join(',') === 'session-keep-test',
  archivedIds.join(','),
)
check('backup housekeeping empties the dead ids out of the pin set', pinnedIds.length === 0, pinnedIds.join(','))
const scrubbed = await readFile(staleBackup, 'utf8')
check('backup housekeeping dropped the dead Session id', !scrubbed.includes('session-gone-forever') && !scrubbed.includes('session-manager-test'), scrubbed)
check('backup housekeeping kept the live Session id', scrubbed.includes('session-keep-test'), scrubbed)
const untouched = await readFile(liveBackup, 'utf8')
check('backup housekeeping leaves a clean backup alone', untouched.includes('session-keep-test'), untouched)

// A registry that is still starting cannot answer its id sets. The file sweep is
// the actual job and must still run: failing over a set nobody can read yet would
// report "nothing to clean up" for a Host that has work to do.
const realRegistry = services.get('workspaceRegistry')
services.set('workspaceRegistry', {
  list: realRegistry.list,
  get archivedSessionIds() { throw new Error('workspace registry is not started yet') },
  get pinnedSessionIds() { throw new Error('workspace registry is not started yet') },
  async stopSessionActivity() {},
  async unarchiveSession() {},
  async unpinSession() {},
})
result = await call(backupUpkeep, makeRequest({ body: '{}' }))
check(
  'backup housekeeping survives an unreadable registry',
  result.response.status === 200 && result.payload.ok === true && result.payload.staleIds === 0,
  JSON.stringify(result.payload),
)
services.set('workspaceRegistry', realRegistry)

// The same for the purge: a registry that cannot list workspaces must not stop the
// files from being removed.
services.set('workspaceRegistry', {
  list() { throw new Error('workspace registry is not started yet') },
  get archivedSessionIds() { return [] },
  get pinnedSessionIds() { return [] },
  async stopSessionActivity() {},
  async unarchiveSession() {},
  async unpinSession() {},
})
result = await call(purge, makeRequest({ body: JSON.stringify({ sessionId: 'session-keep-test' }) }))
check(
  'a purge survives a registry that cannot list',
  result.response.status === 200 && result.payload.ok === true && result.payload.workspaces === 0,
  JSON.stringify(result.payload),
)
services.set('workspaceRegistry', realRegistry)

// A Host without a projection-cache table cannot sweep the cache: it says so.
services.delete('sessionProjectionCache')
result = await call(cacheUpkeep, makeRequest({ body: '{}' }))
check('cache housekeeping reports an unavailable cache', result.response.status === 200 && result.payload.skipped === 'projection-cache-unavailable', JSON.stringify(result.payload))

services.set('sessionProjectionCache', { table: { keys() { throw new Error('table offline') }, async delete() { return false } } })
result = await call(cacheUpkeep, makeRequest({ body: '{}' }))
check('cache housekeeping reports an unreadable cache', result.response.status === 200 && result.payload.skipped === 'projection-cache-unreadable', JSON.stringify(result.payload))

// A Host whose storages path is a file cannot sweep backups at all.
const orphanHome = join(base, 'orphan-home')
const orphanRoot = join(orphanHome, 'sessions')
await mkdir(orphanRoot, { recursive: true })
await writeFile(join(orphanHome, 'storages'), 'not a directory', 'utf8')
services.set('sessionPersistence', { root: orphanRoot, async flush() {} })
result = await call(backupUpkeep, makeRequest({ body: '{}' }))
check('backup housekeeping reports unreadable storages', result.response.status === 200 && result.payload.skipped === 'storages-unreadable', JSON.stringify(result.payload))

// A sessions root that cannot be listed is not an empty one: every sweep that
// deletes by "unknown id" has to refuse before it touches the registry.
services.set('sessionPersistence', { root: join(base, 'orphan-home', 'missing-sessions'), async flush() {} })
result = await call(backupUpkeep, makeRequest({ body: '{}' }))
check('backup housekeeping refuses an unreadable sessions root', result.response.status === 200 && result.payload.skipped === 'sessions-unreadable', JSON.stringify(result.payload))
result = await call(cacheUpkeep, makeRequest({ body: '{}' }))
check('cache housekeeping refuses an unreadable sessions root', result.response.status === 200 && result.payload.skipped === 'sessions-unreadable', JSON.stringify(result.payload))

// Without the sessions root the known set would hold only the live store: every
// log on disk would look deleted. Both sweeps have to refuse, and the registry
// must keep its ids untouched.
services.set('sessionPersistence', { root: undefined, async flush() {} })
archivedIds.push('session-gone-forever')
const archivedBeforeRootless = archivedIds.join(',')
result = await call(backupUpkeep, makeRequest({ body: '{}' }))
check(
  'backup housekeeping refuses without the sessions root',
  result.response.status === 200 && result.payload.skipped === 'sessions-root-unavailable' && result.payload.staleIds === 0,
  JSON.stringify(result.payload),
)
check(
  'backup housekeeping leaves the registry alone without the sessions root',
  archivedIds.join(',') === archivedBeforeRootless,
  archivedIds.join(','),
)
result = await call(cacheUpkeep, makeRequest({ body: '{}' }))
check(
  'cache housekeeping refuses without the sessions root',
  result.response.status === 200 && result.payload.skipped === 'sessions-root-unavailable',
  JSON.stringify(result.payload),
)
archivedIds.splice(archivedIds.indexOf('session-gone-forever'), 1)

// An empty root must not resolve to the process working directory and start
// deleting look-alike folders there.
services.set('sessionPersistence', { root: '', async flush() {}, async list() { return headers.map((header) => ({ header })) } })
result = await call(purge, makeRequest({ body: JSON.stringify({ sessionId: 'session-ghost-test' }) }))
check(
  'an empty sessions root does not turn into the working directory',
  result.response.status === 200 && result.payload.directories.length === 0 && result.payload.leftovers.length === 0 && result.payload.directoriesUnresolved === true,
  JSON.stringify(result.payload),
)

// A sessions root that exists but cannot be listed must not be reported as a
// clean deletion: the logs are still there, so the caller has to be told.
const brokenRoot = join(base, 'broken-sessions')
await writeFile(brokenRoot, 'not a directory')
services.set('sessionPersistence', { root: brokenRoot, async flush() {}, async list() { return headers.map((header) => ({ header })) } })
result = await call(purge, makeRequest({ body: JSON.stringify({ sessionId: 'session-ghost-test' }) }))
check(
  'an unreadable sessions root is reported as unfinished',
  result.response.status === 200 && result.payload.directoriesUnresolved === true,
  JSON.stringify(result.payload),
)

// A real fault is a 500, not a crash.
services.set('sessionPersistence', {
  root,
  async flush() {},
  async list() { return headers.map((header) => ({ header })) },
})
services.set('sessionProjectionCache', { table: cacheTable })
const realGet = ctx.get
ctx.get = (key) => {
  if (key === 'sessionProjectionCache') throw new Error('boom')
  return realGet(key)
}
result = await call(cacheUpkeep, makeRequest({ body: '{}' }))
check('a housekeeping failure is a 500', result.response.status === 500 && result.payload.error === 'upkeep-failed', JSON.stringify(result.payload))
ctx.get = realGet

// A merged-view failure falls back to the raw persistence listing instead of
// losing the console.
services.set('sessionQuery', { async listSessions() { throw new Error('index offline') } })
result = await call(inventory, makeRequest({ method: 'GET' }))
check(
  'an inventory falls back to the persistence listing',
  result.response.status === 200 && Array.isArray(result.payload.sessions) && result.payload.sessions.length === 6,
  JSON.stringify(result.payload),
)

// With both sources down the failure is reported, not thrown.
services.set('sessionPersistence', { root, async flush() {}, async list() { throw new Error('logs offline') } })
result = await call(inventory, makeRequest({ method: 'GET' }))
check(
  'an inventory failure is reported',
  result.response.status === 500 && result.payload.error === 'inventory-failed',
  JSON.stringify(result.payload),
)

// A purge whose descendant lookup fails still deletes the Session itself, and
// says that the family is incomplete.
result = await call(purge, makeRequest({ body: JSON.stringify({ sessionId: 'session-keep-test' }) }))
check(
  'a broken descendant lookup still purges the target',
  result.response.status === 200 && result.payload.descendants === 0 && result.payload.descendantsUnresolved === true && !existsSync(kept),
  JSON.stringify(result.payload),
)

/* ---------------------------------------------------- regression suite */

{
  function makeIsolatedHost() {
    const routesIso = new Map()
    const servicesIso = new Map()
    const events = []
    const ctxIso = {
      effect(fn) {
        const dispose = fn()
        return typeof dispose === 'function' ? dispose : () => {}
      },
      get(key) { return servicesIso.get(key) },
      webServer: {
        register(route) {
          routesIso.set(route.path, route)
          return () => routesIso.delete(route.path)
        },
      },
      parallel: async (event, payload) => { events.push('parallel:' + event + ':' + payload.sessionId) },
      waterfall: async () => [],
    }
    host.apply(ctxIso)
    const post = async (path, body, extra = {}) => {
      const response = makeResponse()
      const request = makeRequest({ body: typeof body === 'string' ? body : JSON.stringify(body), ...extra })
      await routesIso.get(path).handler(request, response)
      return { status: response.status, payload: response.body === '' ? undefined : JSON.parse(response.body), response }
    }
    return { ctx: ctxIso, services: servicesIso, routes: routesIso, events, post }
  }

  async function makeHome(label) {
    const home = await mkdtemp(join(tmpdir(), 'sp-reg-' + label + '-'))
    const sessionsDir = join(home, 'sessions')
    const projDir = join(sessionsDir, '--P--')
    const storages = join(home, 'storages')
    await mkdir(projDir, { recursive: true })
    await mkdir(storages, { recursive: true })
    return { home, sessionsDir, projDir, storages }
  }

  async function seedSessionDir(projDir, id) {
    const dir = join(projDir, id)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'session.v4.jsonl.zstd'), 'log-' + id)
    return dir
  }

  // R1: admission gates close before deletion; failed members keep archive/pin/workspace.
  {
    const env = makeIsolatedHost()
    const { home, sessionsDir, projDir } = await makeHome('gate')
    const okId = 'session-gate-ok'
    const badId = 'session-gate-bad'
    const dirOk = await seedSessionDir(projDir, okId)
    const dirBad = await seedSessionDir(projDir, badId)
    const archivedSet = new Set()
    const pinnedSet = new Set([okId, badId])
    const archiveOpts = []
    env.services.set('workspaceRegistry', {
      list: () => [{
        sessionIds: [],
        accounts: (id) => id === okId || id === badId,
        detachSession: async (id) => { env.events.push('detach:' + id) },
      }],
      get archivedSessionIds() { return [...archivedSet] },
      get pinnedSessionIds() { return [...pinnedSet] },
      async archiveSession(id, options) { archiveOpts.push({ id, options }); env.events.push('archive:' + id); archivedSet.add(id) },
      async stopSessionActivity() { throw new Error('private stopSessionActivity must not be preferred over ctx.parallel') },
      async unarchiveSession(id) { env.events.push('unarchive:' + id); archivedSet.delete(id) },
      async unpinSession(id) { env.events.push('unpin:' + id); pinnedSet.delete(id) },
    })
    const projCacheMap = new Map([[okId, { cached: 1 }], [badId, { cached: 1 }]])
    env.services.set('sessionProjectionCache', {
      table: {
        get: (id) => projCacheMap.get(id),
        keys: () => projCacheMap.keys(),
        delete: async (id) => projCacheMap.delete(id),
      },
    })
    await mkdir(join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })
    const bakOk = join(home, 'storages', 'session_projcache', 'sessions', okId + '.json.bak.202601010000')
    const bakBad = join(home, 'storages', 'session_projcache', 'sessions', badId + '.json.bak.202601010000')
    await writeFile(bakOk, '{}')
    await writeFile(bakBad, '{}')
    env.services.set('sessionPersistence', {
      root: sessionsDir,
      capabilities: () => ({ delete: true }),
      async flush() { env.events.push('flush') },
      async list() { return [{ header: { id: okId } }, { header: { id: badId } }] },
      async reserveDeletion(id) {
        env.events.push('reserve:' + id)
        return {
          dir: join(projDir, id),
          async delete() {
            env.events.push('delete:' + id)
            if (id === badId) throw new Error('locked by peer')
            await rm(join(projDir, id), { recursive: true, force: true })
          },
          async release() { env.events.push('release:' + id) },
        }
      },
    })
    try {
      const r = await env.post(PURGE, { sessionIds: [okId, badId] })
      check('R1 batch purge answers 200 with per-session results', r.status === 200 && Array.isArray(r.payload.results) && r.payload.results.length === 2, JSON.stringify(r.payload))
      const lastArchive = Math.max(env.events.indexOf('archive:' + okId), env.events.indexOf('archive:' + badId))
      const firstDelete = env.events.indexOf('delete:' + okId)
      check('R1 archives every member before deleting any files', lastArchive >= 0 && firstDelete > lastArchive && env.events.indexOf('flush') < firstDelete, env.events.join(','))
      check('R1 passes stopActivity:true and stops via public ctx.parallel', archiveOpts.every((a) => a.options && a.options.stopActivity === true) && env.events.includes('parallel:workspace/session-stop:' + okId) && env.events.includes('parallel:workspace/session-stop:' + badId))
      check('R1 removes clean member files and leaves failed member files', !existsSync(dirOk) && existsSync(dirBad))
      check('R1 unarchives and unpins only the clean member', !archivedSet.has(okId) && archivedSet.has(badId) && !pinnedSet.has(okId) && pinnedSet.has(badId), JSON.stringify({ archivedSet: [...archivedSet], pinnedSet: [...pinnedSet] }))
      check('R1 uses accounts() (not filtered sessionIds) and keeps failed member in its workspace', env.events.includes('detach:' + okId) && !env.events.includes('detach:' + badId), env.events.filter((e) => e.startsWith('detach:')).join(','))
      const resOk = r.payload.results.find((x) => x.sessionId === okId)
      const resBad = r.payload.results.find((x) => x.sessionId === badId)
      check('R1 reports leftovers for the failed member and clean leftovers for the clean one', resOk && resBad && resOk.leftovers.length === 0 && resBad.leftovers.length > 0 && resBad.ok === true, JSON.stringify(r.payload.results))
      check('R1 releases every deletion reservation including failed ones', env.events.includes('release:' + okId) && env.events.includes('release:' + badId))
      check('R1 deletes projection cache and per-record backups only for clean members', !projCacheMap.has(okId) && projCacheMap.has(badId) && resOk.cacheRemoved === 1 && resBad.cacheRemoved === 0 && !existsSync(bakOk) && existsSync(bakBad), JSON.stringify({ cacheLeft: [...projCacheMap.keys()], bakOk: existsSync(bakOk), bakBad: existsSync(bakBad) }))
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  }

  // R2: SessionAlreadyOwnedError retry releases before sleeping; capabilities().delete=false falls back.
  {
    const env = makeIsolatedHost()
    const { home, sessionsDir, projDir } = await makeHome('retry')
    const id1 = 'session-retry-one'
    const id2 = 'session-retry-two'
    const dir1 = await seedSessionDir(projDir, id1)
    const dir2 = await seedSessionDir(projDir, id2)
    let reserves = 0
    const seq = []
    env.services.set('sessionPersistence', {
      root: sessionsDir,
      capabilities: () => ({ delete: true }),
      async flush() {},
      async list() { return [{ header: { id: id1 } }, { header: { id: id2 } }] },
      async reserveDeletion(id) {
        reserves += 1
        seq.push('reserve')
        const attempt = reserves
        return {
          dir: join(projDir, id),
          async delete() {
            seq.push('delete')
            if (attempt === 1) throw Object.assign(new Error('write claim held'), { name: 'SessionAlreadyOwnedError' })
            await rm(join(projDir, id), { recursive: true, force: true })
          },
          async release() { seq.push('release') },
        }
      },
    })
    try {
      const r = await env.post(PURGE, { sessionId: id1 })
      check('R2 retries SessionAlreadyOwnedError and succeeds', r.status === 200 && r.payload.ok === true && !existsSync(dir1), JSON.stringify(r.payload))
      check('R2 releases the reservation before retrying', seq.join(',') === 'reserve,delete,release,reserve,delete,release', seq.join(','))

      let reserveCallsWhenUnsupported = 0
      env.services.set('sessionPersistence', {
        root: sessionsDir,
        capabilities: () => ({ delete: false }),
        async flush() {},
        async list() { return [{ header: { id: id2 } }] },
        async reserveDeletion() { reserveCallsWhenUnsupported += 1; throw new Error('unsupported') },
      })
      const r2 = await env.post(PURGE, { sessionId: id2 })
      check('R2 capabilities().delete=false uses directory fallback without calling reserveDeletion', r2.status === 200 && reserveCallsWhenUnsupported === 0 && !existsSync(dir2) && r2.payload.directories.length === 1, JSON.stringify(r2.payload))
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  }

  // R3: one listing per phase and one flush per batch; overlapping API batches serialize; validation.
  {
    const env = makeIsolatedHost()
    const { home, sessionsDir, projDir } = await makeHome('batch')
    const a = 'session-batch-a'
    const b = 'session-batch-b'
    const c = 'session-batch-c'
    const childId = 'session-batch-child'
    for (const id of [a, b, c, childId]) await seedSessionDir(projDir, id)
    const headersB = [
      { id: a }, { id: b }, { id: c },
      { id: childId, parentSession: a, origin: 'subagent' },
    ]
    let listCalls = 0
    let flushCalls = 0
    const timeline = []
    env.services.set('sessionQuery', { async listSessions() { listCalls += 1; return headersB.map((header) => ({ header })) } })
    env.services.set('sessionPersistence', {
      root: sessionsDir,
      capabilities: () => ({ delete: true }),
      async flush() { flushCalls += 1 },
      async list() { return headersB.map((header) => ({ header })) },
      async reserveDeletion(id) {
        return {
          dir: join(projDir, id),
          async delete() {
            timeline.push('start:' + id)
            await new Promise((resolveWait) => setTimeout(resolveWait, 25))
            await rm(join(projDir, id), { recursive: true, force: true })
            timeline.push('end:' + id)
          },
          async release() {},
        }
      },
    })
    try {
      const [r1, r2] = await Promise.all([
        env.post(PURGE, { sessionIds: [a] }),
        env.post(PURGE, { sessionIds: [b, c] }),
      ])
      check('R3 both concurrent batches succeed', r1.status === 200 && r2.status === 200, JSON.stringify([r1.status, r2.status]))
      check('R3 lists sessions once per phase (not per member)', listCalls === 4, String(listCalls))
      check('R3 flushes persistence once per batch', flushCalls === 2, String(flushCalls))
      const lastEndBatch1 = Math.max(timeline.indexOf('end:' + a), timeline.indexOf('end:' + childId))
      const firstStartBatch2 = Math.min(timeline.indexOf('start:' + b), timeline.indexOf('start:' + c))
      check('R3 serializes overlapping batches (no interleaved deletion)', firstStartBatch2 > lastEndBatch1 && lastEndBatch1 >= 0, timeline.join(','))
      check('R3 purged child but not unrelated sessions', !existsSync(join(projDir, a)) && !existsSync(join(projDir, childId)) && !existsSync(join(projDir, b)) && !existsSync(join(projDir, c)))
      const emptyBatch = await env.post(PURGE, { sessionIds: [] })
      const hugeBatch = await env.post(PURGE, { sessionIds: Array.from({ length: 101 }, (_, i) => 'session-pad-' + i) })
      const badBatch = await env.post(PURGE, { sessionIds: ['../escape'] })
      check('R3 rejects empty, oversized and invalid sessionIds arrays with 400', emptyBatch.status === 400 && hugeBatch.status === 400 && badBatch.status === 400)
      const dup = await env.post(PURGE, { sessionIds: [b, b] })
      check('R3 deduplicates repeated ids inside one batch', dup.status === 200 && dup.payload.results.length === 1 && dup.payload.results[0].sessionId === b, JSON.stringify(dup.payload))
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  }

  // R4: live entry release honours announcement/appending guards instead of bare detach().
  {
    const env = makeIsolatedHost()
    const { home, sessionsDir, projDir } = await makeHome('live')
    const a = 'session-live-plain'
    const b = 'session-live-dispatch'
    const c = 'session-live-appending'
    for (const id of [a, b, c]) await seedSessionDir(projDir, id)
    const store = new Map()
    const entryA = { announcement: 'complete', appending: false, detachRequested: false, detach() { entryA.detached = true; store.delete(a) } }
    const entryB = { announcement: 'dispatching', appending: false, detachRequested: false, detach() { throw new Error('must not detach while dispatching') } }
    const entryC = { announcement: 'complete', appending: true, detachRequested: false, detach() { throw new Error('must not detach while appending') } }
    store.set(a, entryA); store.set(b, entryB); store.set(c, entryC)
    env.services.set('sessions', { store })
    env.services.set('sessionPersistence', { root: sessionsDir, async flush() {}, async list() { return [{ header: { id: a } }, { header: { id: b } }, { header: { id: c } }] } })
    try {
      const r = await env.post(PURGE, { sessionIds: [a, b, c] })
      check('R4 batch removes all three log directories', r.status === 200 && !existsSync(join(projDir, a)) && !existsSync(join(projDir, b)) && !existsSync(join(projDir, c)), JSON.stringify(r.payload))
      check('R4 detaches an idle entry immediately', entryA.detached === true && !store.has(a))
      check('R4 defers dispatching/appending entries via detachRequested', entryB.detachRequested === true && entryC.detachRequested === true && store.get(b) === entryB && store.get(c) === entryC)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  }

  // R5: late projection-cache resurrection is re-checked; upkeep uses deleteMany once.
  {
    const env = makeIsolatedHost()
    const { home, sessionsDir, projDir, storages } = await makeHome('cache')
    const dead = 'session-cache-dead'
    const live = 'session-cache-live'
    const orphan = 'session-cache-orphan'
    await seedSessionDir(projDir, dead)
    await seedSessionDir(projDir, live)
    const projCacheDir = join(storages, 'session_projcache', 'sessions')
    await mkdir(projCacheDir, { recursive: true })
    await writeFile(join(projCacheDir, orphan + '.json'), 'x'.repeat(50))
    const cacheMap = new Map([[dead, { row: 1 }], [live, { row: 2 }], [orphan, { row: 3 }]])
    const deleted = []
    const manyBatches = []
    const table = {
      keys: () => cacheMap.keys(),
      get: (id) => cacheMap.get(id),
      async delete(id) { deleted.push(id); return cacheMap.delete(id) },
      async deleteMany(keys) { manyBatches.push([...keys]); let n = 0; for (const k of keys) { if (cacheMap.delete(k)) n += 1; deleted.push(k) } return n },
    }
    env.services.set('sessionProjectionCache', { table })
    env.services.set('sessionPersistence', { root: sessionsDir, async flush() {}, async list() { return [{ header: { id: dead } }, { header: { id: live } }] } })
    try {
      const r = await env.post(PURGE, { sessionId: dead })
      check('R5 purge removes the projection cache row', r.status === 200 && r.payload.cacheRemoved === 1 && !cacheMap.has(dead), JSON.stringify(r.payload))
      cacheMap.set(dead, { resurrected: true })
      await new Promise((resolveWait) => setTimeout(resolveWait, 300))
      check('R5 delayed recheck removes a row resurrected by async dispose flush', !cacheMap.has(dead) && cacheMap.has(live), JSON.stringify([...cacheMap.keys()]))
      const upkeep = await env.post(CACHE_UPKEEP, {})
      check('R5 orphan cache upkeep batches via deleteMany and protects live rows', upkeep.status === 200 && upkeep.payload.removed === 1 && upkeep.payload.freedBytes === 50 && manyBatches.length === 1 && manyBatches[0].join(',') === orphan && cacheMap.has(live) && !cacheMap.has(orphan), JSON.stringify({ upkeep: upkeep.payload, manyBatches }))
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  }

  // R6: junction/symlink project folders protect their live Sessions; residue and links are handled safely.
  {
    const env = makeIsolatedHost()
    const { home, sessionsDir, projDir, storages } = await makeHome('links')
    const linkedId = 'session-linked-live'
    const orphanId = 'session-orphan-link'
    const residueId = 'session-linked-live~deleting-0123456789ab'
    const outside = join(home, 'outside-proj')
    await seedSessionDir(outside, linkedId)
    await seedSessionDir(projDir, residueId)
    const linkProj = join(sessionsDir, '--Linked--')
    let junctionOk = true
    try { await symlink(outside, linkProj, process.platform === 'win32' ? 'junction' : 'dir') } catch { junctionOk = false }
    const cacheMap = new Map([[linkedId, {}], [orphanId, {}], [residueId, {}]])
    env.services.set('sessionProjectionCache', { table: { keys: () => cacheMap.keys(), async delete(id) { return cacheMap.delete(id) } } })
    env.services.set('sessionPersistence', { root: sessionsDir, async flush() {} })
    const emptyReal = join(sessionsDir, '--EmptyReal--')
    await mkdir(emptyReal, { recursive: true })
    const emptyOutside = join(home, 'empty-outside')
    await mkdir(emptyOutside, { recursive: true })
    let emptyLinkOk = true
    try { await symlink(emptyOutside, join(sessionsDir, '--EmptyLink--'), process.platform === 'win32' ? 'junction' : 'dir') } catch { emptyLinkOk = false }
    try {
      const r = await env.post(CACHE_UPKEEP, {})
      const expectedRemoved = junctionOk ? 2 : 3
      check('R6 symlinked project sessions are known (not pruned) and ~deleting- residue is not known', junctionOk && r.status === 200 && r.payload.removed === expectedRemoved && cacheMap.has(linkedId) && !cacheMap.has(orphanId) && !cacheMap.has(residueId), JSON.stringify({ junctionOk, removed: r.payload.removed, keys: [...cacheMap.keys()] }))
      const d = await env.post(DIRECTORY_UPKEEP, {})
      check('R6 empty project sweep removes real empty dirs but never symlinked ones', d.status === 200 && !existsSync(emptyReal) && existsSync(emptyOutside) && (!emptyLinkOk || existsSync(join(sessionsDir, '--EmptyLink--'))) && existsSync(outside), JSON.stringify(d.payload))
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  }

  // R7: external cache scrubbing never rewrites domain files / per-record docs / shard files, and stays atomic.
  {
    const env = makeIsolatedHost()
    const { home, sessionsDir, projDir, storages } = await makeHome('scrub')
    const dead = 'session-scrub-dead'
    const keep = 'session-scrub-keep'
    await seedSessionDir(projDir, dead)
    await seedSessionDir(projDir, keep)
    const domainFile = join(storages, 'workspace.json')
    const shardFile = join(storages, 'dsh-context', 'overview-cache.v3', 'shard-00.json')
    const unitGlobal = join(storages, 'myunit', 'global.json')
    const unitRecord = join(storages, 'myunit', 'records', dead + '.json')
    const sideCache = join(home, 'third-party-cache', 'state.json')
    await mkdir(join(storages, 'dsh-context', 'overview-cache.v3'), { recursive: true })
    await mkdir(join(storages, 'myunit', 'records'), { recursive: true })
    await mkdir(join(home, 'third-party-cache'), { recursive: true })
    await writeFile(domainFile, JSON.stringify({ unit: 'workspace', global: { archivedSessionIds: [dead] }, tables: {} }, null, 2))
    await writeFile(shardFile, JSON.stringify({ sessions: [{ id: dead, name: 'x' }] }, null, 2))
    await writeFile(unitGlobal, JSON.stringify({ version: 1, record: { sessionIds: [dead] } }, null, 2))
    await writeFile(unitRecord, JSON.stringify({ version: 1, record: { sessions: [dead] } }, null, 2))
    await writeFile(sideCache, JSON.stringify({
      tags: [dead, 'keep-tag'],
      sessionIds: [dead, keep],
      bySession: { [dead]: 1, [keep]: 2 },
      entries: [{ id: dead, title: 'dead' }, { id: keep, title: 'keep' }],
    }, null, 2))
    const beforeDomain = await readFile(domainFile, 'utf8')
    const beforeShard = await readFile(shardFile, 'utf8')
    const beforeGlobal = await readFile(unitGlobal, 'utf8')
    const beforeRecord = await readFile(unitRecord, 'utf8')
    env.services.set('sessionPersistence', { root: sessionsDir, async flush() {}, async list() { return [{ header: { id: dead } }, { header: { id: keep } }] } })
    try {
      const r = await env.post(PURGE, { sessionId: dead })
      check('R7 purge succeeds for scrub fixture', r.status === 200 && !existsSync(join(projDir, dead)), JSON.stringify(r.payload))
      check('R7 never rewrites storage-domain unit files behind their service', (await readFile(domainFile, 'utf8')) === beforeDomain)
      check('R7 never rewrites per-record shard or record files', (await readFile(shardFile, 'utf8')) === beforeShard && (await readFile(unitGlobal, 'utf8')) === beforeGlobal && (await readFile(unitRecord, 'utf8')) === beforeRecord)
      const scrubbed = JSON.parse(await readFile(sideCache, 'utf8'))
      check('R7 scrubs session-keyed ids and record objects in side caches', scrubbed.sessionIds.join(',') === keep && Object.keys(scrubbed.bySession).join(',') === keep && scrubbed.entries.length === 1 && scrubbed.entries[0].id === keep, JSON.stringify(scrubbed))
      check('R7 leaves bare ids in non-session arrays (tags) untouched', scrubbed.tags.length === 2 && scrubbed.tags.includes(dead), JSON.stringify(scrubbed.tags))
      const sideFiles = await readdir(join(home, 'third-party-cache'))
      check('R7 atomic cache write leaves no temp files behind', sideFiles.length === 1 && sideFiles[0] === 'state.json', sideFiles.join(','))
      check('R7 reports cachesScrubbed on the purge payload', typeof r.payload.cachesScrubbed === 'number' && r.payload.cachesScrubbed >= 1, JSON.stringify(r.payload))
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  }

  // R8: oversized bodies are drained before responding; finished responses are not written twice.
  {
    const env = makeIsolatedHost()
    env.services.set('sessionPersistence', { root: join(env.ctx.get('x') || tmpdir(), 'none') })
    let pulls = 0
    const response = makeResponse()
    const request = makeRequest({
      chunks: [Buffer.from('{"sessionId":"'), Buffer.alloc(17000, 97), Buffer.from('"}')],
      onPull: () => { pulls += 1 },
    })
    await env.routes.get(PURGE).handler(request, response)
    check('R8 oversized request body is fully drained before the 400', pulls === 3 && response.status === 400 && response.body !== '' && JSON.parse(response.body).error === 'invalid-request', JSON.stringify({ pulls, status: response.status, body: response.body }))

    const ended = makeResponse()
    ended.writableEnded = true
    await env.routes.get(PURGE).handler(makeRequest({ body: '{}' }), ended)
    check('R8 never writes to a response whose writableEnded is already set', ended.status === 0 && ended.body === '')
  }
}
await rm(base, { recursive: true, force: true })

check('the temporary DSH_HOME is cleaned up', !existsSync(base))

if (failures > 0) {
  console.log(`\n${failures} check(s) failed`)
  process.exitCode = 1
} else {
  console.log('\nall checks passed')
}
