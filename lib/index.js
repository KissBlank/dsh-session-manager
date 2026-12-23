/**
 * Session Manager — the Host half.
 *
 * DSH's archive action only hides a Session. Everything the Session owns stays
 * behind: the JSONL log under `<DSH_HOME>/sessions/<project>/<id>/`, its entry
 * in the Workspace record, the archive and pin ids in the Workspace domain, and
 * the projection cache under `<DSH_HOME>/storages/session_projcache/`. This
 * plugin finishes that job for exactly one Session at a time:
 *
 *   1. stop whatever still runs for it (`workspace/session-stop`, the seam the
 *      agent and job packages listen on) and let a draining turn settle,
 *   2. release the in-memory Session so the Host stops publishing it,
 *   3. drop its membership from every Workspace plus its archive and pin ids,
 *   4. delete its Session directories (the log is the single source of truth),
 *      together with every sub-agent Session it spawned — those logs live in
 *      their own directories and the sidebar never shows them, so leaving them
 *      behind would silently keep a copy of the deleted work,
 *   5. delete its projection-cache record.
 *
 * The browser half asks for this over one loopback route on the Host's own
 * webServer, behind the same request fence the shipped `/api` uses — this route
 * can delete user data, so it answers POST only, same-origin only.
 */

import { lstat, readdir, readFile as readTextFile, rename, rm, rmdir, stat as statPath, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'

export const name = 'session-manager'

export const inject = ['webServer']

/** Delete one Session; the browser half calls this for every deletion. */
const ROUTE = '/session-manager/api/purge'
/** Read-only metadata the console needs and the browser list does not carry. */
const INVENTORY_ROUTE = '/session-manager/api/inventory'
/** Drop projection-cache records whose Session no longer exists. */
const CACHE_UPKEEP_ROUTE = '/session-manager/api/maintenance/cache'
/** Drop project folders under the sessions root that hold no Session. */
const DIRECTORY_UPKEEP_ROUTE = '/session-manager/api/maintenance/directories'
/** Drop storage backups that still name Sessions which no longer exist. */
const BACKUP_UPKEEP_ROUTE = '/session-manager/api/maintenance/backups'
/** `session-` followed by an opaque id; the shape also rules out path traversal. */
const SESSION_ID = /^session-[A-Za-z0-9-]{4,}$/
const MAX_BODY_BYTES = 16 * 1024
const IDLE_TIMEOUT_MS = 3000
const IDLE_POLL_MS = 120
/** Minimum idle grace per family member once the shared drain budget is spent. */
const DELETE_RETRY_DELAYS_MS = [150, 400]
const MAX_BATCH_IDS = 100
/** Delayed cache rechecks after detach: session/disposed writes the row back asynchronously. */
const CACHE_RECHECK_DELAYS_MS = [200, 1200]

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1', '0:0:0:0:0:0:0:1'])

export function apply(ctx) {
  const routes = [
    { path: ROUTE, label: 'session-manager: purge route', handler: (request, response) => handlePurge(ctx, request, response) },
    { path: INVENTORY_ROUTE, label: 'session-manager: inventory route', handler: (request, response) => handleInventory(ctx, request, response) },
    { path: CACHE_UPKEEP_ROUTE, label: 'session-manager: cache upkeep route', handler: (request, response) => handleUpkeep(ctx, request, response, 'cache') },
    { path: DIRECTORY_UPKEEP_ROUTE, label: 'session-manager: directory upkeep route', handler: (request, response) => handleUpkeep(ctx, request, response, 'directories') },
    { path: BACKUP_UPKEEP_ROUTE, label: 'session-manager: backup upkeep route', handler: (request, response) => handleUpkeep(ctx, request, response, 'backups') },
  ]
  for (const route of routes) {
    ctx.effect(
      () => ctx.webServer.register({ kind: 'exact', path: route.path, handler: route.handler }),
      route.label,
    )
  }
}

/** Answer the console's read-only request. Always writes a response. */
async function handleInventory(host, request, response) {
  if (request.method !== 'GET') {
    sendJson(response, 405, { ok: false, error: 'method-not-allowed' }, { allow: 'GET' })
    return
  }
  const refusal = requestRefusal(host, request)
  if (refusal !== undefined) {
    sendJson(response, refusal, { ok: false, error: 'refused' })
    return
  }
  try {
    sendJson(response, 200, { ok: true, sessions: await inventory(host) })
  } catch (error) {
    sendJson(response, 500, { ok: false, error: 'inventory-failed', message: messageOf(error) })
  }
}

/**
 * Session headers across the live and persisted corpora.
 *
 * Only fields the browser Session list lacks are returned: the console sorts by
 * creation time, which the list snapshot does not carry. A conflicting live and
 * persisted pair makes `listSessions` throw; the persistence listing is then used
 * on its own, so the console still opens with every log on disk. When neither
 * source answers this throws, because an empty list would look like an empty
 * corpus.
 */
async function inventory(host) {
  const records = await sessionHeaders(host)
  if (records === null) throw new Error('Session headers are unavailable')
  const sessions = []
  for (const record of records) {
    const header = record?.header
    if (header === undefined || header === null || typeof header.id !== 'string') continue
    sessions.push({
      id: header.id,
      createdAt: typeof header.createdAt === 'number' ? header.createdAt : null,
      parentId: typeof header.parentSession === 'string' ? header.parentSession : null,
      origin: typeof header.origin === 'string' ? header.origin : null,
    })
  }
  return sessions
}

/**
 * Housekeeping: the debris a deletion does not own.
 *
 * Deleting a Session removes exactly that Session's record and folder. Anything
 * left behind by an older deletion — cache records whose log is already gone, a
 * project folder that no longer holds a Session — is invisible debris. These two
 * routes clear it, and both are deliberately conservative: a live Session (in
 * memory, or on disk) is never touched, and nothing outside the sessions root is
 * removed.
 */
async function handleUpkeep(host, request, response, kind) {
  if (request.method !== 'POST') {
    sendJson(response, 405, { ok: false, error: 'method-not-allowed' }, { allow: 'POST' })
    return
  }
  const refusal = requestRefusal(host, request)
  if (refusal !== undefined) {
    sendJson(response, refusal, { ok: false, error: 'refused' })
    return
  }
  try {
    const payload = kind === 'cache'
      ? await pruneOrphanProjections(host)
      : kind === 'directories'
        ? await pruneEmptyProjects(host)
        : await pruneStaleBackups(host)
    sendJson(response, 200, { ok: true, kind, ...payload })
  } catch (error) {
    sendJson(response, 500, { ok: false, error: 'upkeep-failed', kind, message: messageOf(error) })
  }
}

/**
 * Every Session the Host still knows about: the live store plus the logs on disk.
 *
 * An id in either place is protected. Consulting both is what makes the sweep
 * safe against the two windows a single source would miss — a Session that was
 * created but not yet flushed, and one whose log exists but is not loaded.
 *
 * `resolved` says whether every source could actually be read. A sweep must not
 * treat an unreadable sessions root as an empty one: doing so would mark every
 * Session on disk as deleted and let the cleanup paths erase their records.
 */
async function knownSessionIds(host) {
  const ids = new Set()
  const store = host.get('sessions')?.store
  if (store instanceof Map) {
    for (const id of store.keys()) if (typeof id === 'string') ids.add(id)
  }
  const root = sessionsRoot(host)
  if (root === undefined) return { ids, resolved: false }
  const scan = await projectDirectories(root)
  let resolved = scan.resolved
  for (const project of scan.directories) {
    let entries
    try {
      entries = await readdir(project, { withFileTypes: true })
    } catch {
      // A project that cannot be listed may still hold live Sessions; the id
      // set is incomplete, so callers that delete anything must refuse to act.
      resolved = false
      continue
    }
    for (const entry of entries) {
      if (!isDirectoryEntry(entry) || isDeletionResidue(entry.name) || !SESSION_ID.test(entry.name)) continue
      ids.add(entry.name)
    }
  }
  return { ids, resolved }
}

/** Root of the Session logs, as the persistence service reports it. */
function sessionsRoot(host) {
  const root = host.get('sessionPersistence')?.root
  return typeof root === 'string' && root.length > 0 ? root : undefined
}

/**
 * Resolve every child directory of the sessions root, refusing escapes.
 *
 * `resolved` distinguishes "the root holds no project" from "the root could not
 * be listed". The two look identical as an empty array but mean opposite
 * things to a sweep that is about to delete records for unknown ids.
 */
async function projectDirectories(root) {
  const resolvedRoot = resolve(root)
  let entries
  try {
    entries = await readdir(resolvedRoot, { withFileTypes: true })
  } catch {
    return { directories: [], resolved: false }
  }
  const projects = []
  for (const entry of entries) {
    // Project folders can be symlinks or junctions (shared drive layouts); ignoring
    // them would make live Sessions inside look orphaned to cache and backup sweeps.
    if (!isDirectoryEntry(entry) || isDeletionResidue(entry.name)) continue
    const candidate = resolve(join(resolvedRoot, entry.name))
    if (!candidate.startsWith(resolvedRoot + sep)) continue
    projects.push(candidate)
  }
  return { directories: projects, resolved: true }
}

/** Dirent for a real folder or a symlink/junction pointing at one. */
function isDirectoryEntry(entry) {
  return entry.isDirectory() || (typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink())
}

/** Persistence staged-deletion marker (`<dir>~deleting-<hex>`), never a Session id. */
function isDeletionResidue(name) {
  return typeof name === 'string' && name.includes('~deleting-')
}

/**
 * Delete projection-cache records whose Session is gone.
 *
 * The domain table is the only writer that keeps memory and disk in step, so the
 * sweep goes through `table.delete` instead of unlinking files behind its back.
 * The record's size is measured first, while the file still exists, so the
 * console can report what left the disk.
 */
async function pruneOrphanProjections(host) {
  // Without the sessions root, the known set would hold only the live store and
  // every log on disk would look deleted — refuse instead of guessing.
  if (sessionsRoot(host) === undefined) {
    return { scanned: 0, removed: 0, freedBytes: 0, skipped: 'sessions-root-unavailable' }
  }
  const known = await knownSessionIds(host)
  if (!known.resolved) {
    return { scanned: 0, removed: 0, freedBytes: 0, skipped: 'sessions-unreadable' }
  }
  const table = host.get('sessionProjectionCache')?.table
  if (table === undefined || typeof table.keys !== 'function' || typeof table.delete !== 'function') {
    return { scanned: 0, removed: 0, freedBytes: 0, skipped: 'projection-cache-unavailable' }
  }
  let ids
  try {
    ids = [...table.keys()]
  } catch {
    return { scanned: 0, removed: 0, freedBytes: 0, skipped: 'projection-cache-unreadable' }
  }
  const directory = projectionCacheDirectory(host)
  const orphans = []
  let orphanBytes = 0
  for (const id of ids) {
    if (typeof id !== 'string' || id === '' || known.ids.has(id)) continue
    orphans.push(id)
    orphanBytes += directory === undefined ? 0 : await fileSize(join(directory, `${id}.json`))
  }
  if (orphans.length === 0) return { scanned: ids.length, removed: 0, freedBytes: 0 }
  if (typeof table.deleteMany === 'function') {
    try {
      const deleted = await table.deleteMany(orphans)
      const count = typeof deleted === 'number' ? deleted : orphans.length
      return { scanned: ids.length, removed: count, freedBytes: count > 0 ? orphanBytes : 0 }
    } catch {
      // Fall through to per-key deletes below.
    }
  }
  let removed = 0
  let freedBytes = 0
  for (const id of orphans) {
    const bytes = directory === undefined ? 0 : await fileSize(join(directory, `${id}.json`))
    let gone = false
    try {
      gone = await table.delete(id)
    } catch {
      gone = false
    }
    if (gone !== false) {
      removed += 1
      freedBytes += bytes
    }
  }
  return { scanned: ids.length, removed, freedBytes }
}

/**
 * `<DSH_HOME>/storages/session_projcache/sessions`, derived from the sessions
 * root so the Host's own DSH_HOME choice is respected. Only used to measure a
 * record before it is deleted; a wrong guess costs a byte count, not a file.
 */
function projectionCacheDirectory(host) {
  const root = sessionsRoot(host)
  if (root === undefined) return undefined
  return join(resolve(root, '..'), 'storages', 'session_projcache', 'sessions')
}

/** Delete project folders that hold no Session at all. */
async function pruneEmptyProjects(host) {
  const root = sessionsRoot(host)
  if (root === undefined) return { scanned: 0, removed: 0, names: [], skipped: 'sessions-root-unavailable' }
  const scan = await projectDirectories(root)
  if (!scan.resolved) return { scanned: 0, removed: 0, names: [], skipped: 'sessions-unreadable' }
  const projects = scan.directories
  const names = []
  for (const project of projects) {
    try {
      const info = await lstat(project)
      // Never rmdir a symlink or junction itself: its target is a real folder elsewhere.
      if (!info.isDirectory() || info.isSymbolicLink()) continue
    } catch {
      continue
    }
    let entries
    try {
      entries = await readdir(project, { withFileTypes: true })
    } catch {
      continue
    }
    if (entries.length > 0) continue
    try {
      await rmdir(project)
      names.push(project)
    } catch {
      // Not empty after all, or a permission problem: leave it.
    }
  }
  return { scanned: projects.length, removed: names.length, names }
}

async function fileSize(path) {
  try {
    const info = await statPath(path)
    return info.isFile() ? info.size : 0
  } catch {
    return 0
  }
}

/**
 * Scrub Session ids out of the storage backups the Host keeps for inspection.
 *
 * When a storage record cannot be read the Host moves the document aside as
 * `<name>.json.bak-<epoch>` and starts over; those files keep naming Sessions
 * that may be deleted later, which is exactly the kind of trace a "delete for
 * good" promise cannot leave behind. Only ids the Host no longer knows are
 * removed: a live Session's id stays, so a backup still describes the corpus it
 * was taken from.
 *
 * The registry's own archive and pin sets are swept first, through the API
 * rather than by editing `workspace.json`: those ids belong to a Session that
 * no longer exists, so `unarchiveSession`/`unpinSession` drop them and write the
 * live document back. A `.bak-*` file is only edited when the id is gone
 * everywhere.
 */
async function pruneStaleBackups(host) {
  // Resolve everything that can refuse before the registry is touched: a sweep
  // that reports "skipped" after rewriting the archive and pin sets would be
  // lying about what it changed.
  if (sessionsRoot(host) === undefined) {
    return { scanned: 0, removed: 0, freedBytes: 0, staleIds: 0, skipped: 'sessions-root-unavailable' }
  }
  const directory = storagesDirectory(host)
  if (directory === undefined) {
    return { scanned: 0, removed: 0, freedBytes: 0, staleIds: 0, skipped: 'storages-unavailable' }
  }
  const known = await knownSessionIds(host)
  if (!known.resolved) {
    return { scanned: 0, removed: 0, freedBytes: 0, staleIds: 0, skipped: 'sessions-unreadable' }
  }
  // Read the directory before the registry is touched: a directory that cannot
  // be listed must produce a skipped answer without any side effect.
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch {
    return { scanned: 0, removed: 0, freedBytes: 0, staleIds: 0, skipped: 'storages-unreadable' }
  }
  const registry = host.get('workspaceRegistry')
  // One id can sit in both sets; count the Session once, not the writes.
  const candidates = new Set()
  if (registry !== undefined) {
    // Both getters go through the registry's `requireState()` and throw while it
    // is still starting; reading them through `readSet` keeps the file sweep —
    // which is the actual job — from failing over a set nobody can read yet.
    for (const id of (await readSet(() => registry.archivedSessionIds)) ?? []) {
      if (!known.ids.has(id)) candidates.add(id)
    }
    for (const id of (await readSet(() => registry.pinnedSessionIds)) ?? []) {
      if (!known.ids.has(id)) candidates.add(id)
    }
  }
  let staleIds = 0
  for (const id of candidates) {
    const unarchived = await settle(() => registry.unarchiveSession(id))
    const unpinned = await settle(() => registry.unpinSession(id))
    if (unarchived || unpinned) staleIds += 1
  }
  let scanned = 0
  let removed = 0
  let freedBytes = 0
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isFile()) {
      // A whole-unit backup: the document still names Sessions inside its arrays.
      if (!entry.name.includes('.bak-')) continue
      scanned += 1
      const before = await fileSize(path)
      let text
      try {
        text = await readTextFile(path)
      } catch {
        continue
      }
      let document
      try {
        document = JSON.parse(text)
      } catch {
        continue
      }
      const scrubbed = scrubSessionIds(document, known.ids)
      if (scrubbed === 0) continue
      const next = `${JSON.stringify(document, null, 2)}\n`
      try {
        await writeFileAtomic(path, next)
      } catch {
        continue
      }
      removed += 1
      const after = await fileSize(path)
      freedBytes += Math.max(0, before - after)
      continue
    }
    if (!entry.isDirectory()) continue
    // Per-record backups live under `<storages>/<unit>/<table>/<id>.json.bak.<stamp>`.
    // Their file name carries the Session id, so a dead id is enough to remove
    // the file — no JSON parsing and no risk of touching a live record.
    const files = []
    await collectFiles(path, 2, files)
    for (const file of files) {
      const id = recordBackupId(basename(file))
      if (id === undefined || known.ids.has(id)) continue
      scanned += 1
      const before = await fileSize(file)
      try {
        await rm(file, { force: true })
        removed += 1
        freedBytes += before
      } catch {
        // Leave it: another sweep can retry.
      }
    }
  }
  return { scanned, removed, freedBytes, staleIds }
}

/**
 * Drop unknown Session ids from every string array in a storage document.
 *
 * The walk is generic on purpose: the backup of a Workspace unit nests ids in
 * `global.archivedSessionIds` and inside each table record's `sessionIds`, and a
 * future unit may put them somewhere else. Only values that look like a Session
 * id and are unknown are dropped; everything else is left byte-for-byte intact.
 */
function scrubSessionIds(value, known, depth = 0) {
  if (depth > 12 || value === null || typeof value !== 'object') return 0
  let removed = 0
  if (Array.isArray(value)) {
    for (let index = value.length - 1; index >= 0; index -= 1) {
      const item = value[index]
      if (typeof item === 'string' && SESSION_ID.test(item) && !known.has(item)) {
        value.splice(index, 1)
        removed += 1
      } else {
        removed += scrubSessionIds(item, known, depth + 1)
      }
    }
    return removed
  }
  for (const key of Object.keys(value)) {
    removed += scrubSessionIds(value[key], known, depth + 1)
  }
  return removed
}

/** `<DSH_HOME>/storages`, next to the sessions root. */
function storagesDirectory(host) {
  const root = sessionsRoot(host)
  if (root === undefined) return undefined
  return join(resolve(root, '..'), 'storages')
}

/** Collect files under a directory, down to `depth` levels below it. */
async function collectFiles(directory, depth, out) {
  if (depth < 0) return
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isFile()) out.push(path)
    else if (entry.isDirectory()) await collectFiles(path, depth - 1, out)
  }
}

/**
 * The Session id inside a per-record storage backup name, or `undefined`.
 *
 * The storage layer names these `<id>.json.bak.<YYYYMMDDHHmm>` when a record
 * cannot be parsed. Only the Session-shaped prefix is accepted; anything else
 * is a backup of some other unit and must not be matched by accident.
 */
function recordBackupId(name) {
  const marker = name.indexOf('.json.bak.')
  if (marker < 0) return undefined
  const id = name.slice(0, marker)
  return SESSION_ID.test(id) ? id : undefined
}

/**
 * Delete per-record backups for every id in `ids`, scanning the storage tree once
 * for the whole batch and returning how many files were removed per Session id.
 */
async function removeRecordBackupsById(host, ids) {
  const counts = new Map()
  const directory = storagesDirectory(host)
  const wanted = ids instanceof Set ? ids : new Set(ids)
  if (directory === undefined || wanted.size === 0) return counts
  const files = []
  await collectFiles(directory, 2, files)
  for (const file of files) {
    const id = recordBackupId(basename(file))
    if (id === undefined || !wanted.has(id)) continue
    try {
      await rm(file, { force: true })
      counts.set(id, (counts.get(id) ?? 0) + 1)
    } catch {
      // Leave it: another sweep can retry.
    }
  }
  return counts
}

/** Atomic tmp+rename replacement so readers never observe a half-written file. */
let tempWriteSeq = 0
async function writeFileAtomic(path, text) {
  tempWriteSeq += 1
  const tempPath = `${path}.sm-${process.pid}-${Date.now().toString(36)}-${tempWriteSeq}.tmp`
  try {
    await writeFile(tempPath, text, 'utf8')
    await rename(tempPath, path)
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {})
    throw error
  }
}

/** Collect `.json` files under a directory, down to `depth` levels below it. */
async function collectJsonFiles(directory, depth, out) {
  if (depth < 0) return
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isFile()) {
      if (entry.name.endsWith('.json')) out.push(path)
      continue
    }
    if (entry.isDirectory() && depth > 0) await collectJsonFiles(path, depth - 1, out)
  }
}

/**
 * Best-effort removal of deleted Session ids from third-party caches.
 *
 * DSH itself is cleaned through the services above. Host-owned storage-domain
 * files (`<storages>/*.json`, per-record `<unit>/<table>/*.json` layouts and
 * `{ unit, global|tables }` / `{ version, record }` envelopes) are NEVER
 * rewritten behind their owning service. Only shallow third-party cache files
 * are considered (`<storages>/<dir>/*.json` and `<DSH_HOME>/<plugin>/*.json`).
 * Matching is conservative (session-named keys/arrays and explicit `id` or
 * `session.id` fields); writes use temp+rename after re-checking mtime and size
 * so a concurrent writer is never clobbered, and unparseable files are skipped.
 */
async function scrubExternalCaches(host, ids) {
  const root = sessionsRoot(host)
  if (root === undefined || ids.length === 0) return 0
  const home = resolve(root, '..')
  const targets = []
  await collectJsonFiles(join(home, 'storages'), 3, targets)
  // Plugin-owned ledgers live one level under DSH_HOME, e.g.
  // `<home>/dsh-claude-style/usage.json`; only direct files are considered.
  let top
  try {
    top = await readdir(home, { withFileTypes: true })
  } catch {
    top = []
  }
  const skip = new Set(['sessions', 'storages', 'profiles', 'dsh-runtimes', 'node_modules', 'logs', 'cache'])
  for (const entry of top) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || skip.has(entry.name)) continue
    await collectJsonFiles(join(home, entry.name), 0, targets)
  }
  // Storage-layer artifacts belong to storage-domain's in-memory services, which
  // write them back on their own schedule: rewriting `<storages>/*.json` domain
  // files or `<unit>/<table>/<key>.json` per-record documents behind their back is
  // either lost on the next domain write or corrupts the live unit. Leave them to
  // their public services and only scrub plugin-owned side caches.
  const storagesDir = join(home, 'storages')
  const candidates = targets.filter((path) => {
    if (path.includes(`${sep}session_projcache${sep}`) || basename(path).includes('.bak')) return false
    if (dirname(path) === storagesDir) return false
    if (path.startsWith(storagesDir + sep)) {
      const rel = path.slice(storagesDir.length + 1).split(sep)
      if (rel.length >= 3) return false
    }
    return true
  })
  const wanted = new Set(ids)
  let changed = 0
  for (const path of candidates) {
    try {
      const beforeStat = await statPath(path)
      const size = beforeStat.isFile() ? beforeStat.size : 0
      if (size === 0 || size > 4 * 1024 * 1024) continue
      const text = await readTextFile(path, 'utf8')
      let mentions = false
      for (const id of wanted) {
        if (text.includes(id)) {
          mentions = true
          break
        }
      }
      if (!mentions) continue
      const document = JSON.parse(text)
      if (isStorageOwnedDocument(document)) continue
      const count = scrubSessionRefs(document, wanted)
      if (count === 0) continue
      // Do not clobber a writer that updated the cache while we were reading it.
      const afterStat = await statPath(path)
      if (afterStat.mtimeMs !== beforeStat.mtimeMs || afterStat.size !== beforeStat.size) continue
      await writeFileAtomic(path, `${JSON.stringify(document, null, 2)}\n`)
      changed += count
    } catch {
      // A cache with an unexpected shape is left alone.
    }
  }
  return changed
}

/** True for storage-domain envelopes (single-file units or per-record documents). */
function isStorageOwnedDocument(document) {
  if (document === null || typeof document !== 'object' || Array.isArray(document)) return false
  if (typeof document.unit === 'string' && ('global' in document || 'tables' in document)) return true
  return typeof document.version === 'number' && 'record' in document
}

/**
 * Remove deleted Session references from a parsed third-party JSON document.
 *
 * Deliberately conservative so an id-shaped string in an unrelated field (a tag,
 * a token, an external correlation id) is never mistaken for a Session reference:
 * bare strings in arrays and object keys are only removed under keys that name
 * Sessions (`sessions`, `sessionIds`, ...); array entries carrying an explicit
 * `id` / `session.id` field are matched by that field.
 */
function scrubSessionRefs(value, wanted, depth = 0, keyHint = '') {
  if (depth > 12 || value === null || typeof value !== 'object') return 0
  let changed = 0
  const sessionKeyed = /session/i.test(keyHint)
  if (Array.isArray(value)) {
    for (let index = value.length - 1; index >= 0; index -= 1) {
      const item = value[index]
      if (typeof item === 'string') {
        if (sessionKeyed && wanted.has(item)) {
          value.splice(index, 1)
          changed += 1
        }
        continue
      }
      if (item !== null && typeof item === 'object') {
        const id = sessionIdOf(item)
        if (id !== undefined && wanted.has(id)) {
          value.splice(index, 1)
          changed += 1
          continue
        }
        changed += scrubSessionRefs(item, wanted, depth + 1, keyHint)
      }
    }
    return changed
  }
  for (const key of Object.keys(value)) {
    if (sessionKeyed && wanted.has(key)) {
      delete value[key]
      changed += 1
      continue
    }
    changed += scrubSessionRefs(value[key], wanted, depth + 1, key)
  }
  return changed
}

/** The Session id a record-like object carries, if any. */
function sessionIdOf(value) {
  if (value === null || typeof value !== 'object') return undefined
  if (typeof value.id === 'string' && SESSION_ID.test(value.id)) return value.id
  const session = value.session
  if (session !== null && typeof session === 'object' && typeof session.id === 'string' && SESSION_ID.test(session.id)) {
    return session.id
  }
  return undefined
}

/** Answer one HTTP request. Always writes a response; never throws at the caller. */
async function handlePurge(host, request, response) {
  if (request.method !== 'POST') {
    sendJson(response, 405, { ok: false, error: 'method-not-allowed' }, { allow: 'POST' })
    return
  }
  const refusal = requestRefusal(host, request)
  if (refusal !== undefined) {
    sendJson(response, refusal, { ok: false, error: 'refused' })
    return
  }
  let body
  try {
    body = await readJsonBody(request, MAX_BODY_BYTES)
  } catch (error) {
    sendJson(response, 400, { ok: false, error: 'invalid-request', message: messageOf(error) })
    return
  }
  const isBatch = body !== null && typeof body === 'object' && Array.isArray(body.sessionIds)
  const rawIds = isBatch
    ? body.sessionIds.map((value) => (typeof value === 'string' ? value.trim() : ''))
    : [typeof body?.sessionId === 'string' ? body.sessionId.trim() : '']
  if (rawIds.length === 0 || rawIds.length > MAX_BATCH_IDS || rawIds.some((id) => !SESSION_ID.test(id))) {
    sendJson(response, 400, { ok: false, error: 'invalid-session-id', message: 'expected sessionId or a non-empty sessionIds array of at most ' + MAX_BATCH_IDS + ' Session ids' })
    return
  }
  const ids = [...new Set(rawIds)]
  try {
    const results = await runSerializedPurge(() => purgeBatch(host, ids))
    if (!isBatch) {
      const first = results[0]
      if (first.ok !== true) {
        sendJson(response, 500, { ok: false, error: 'purge-failed', message: first.error ?? 'purge failed' })
        return
      }
      const payload = { ...first }
      delete payload.ok
      sendJson(response, 200, { ok: true, ...payload })
      return
    }
    sendJson(response, 200, { ok: results.every((entry) => entry.ok === true), results })
  } catch (error) {
    sendJson(response, 500, { ok: false, error: 'purge-failed', message: messageOf(error) })
  }
}

/** Serialize purge batches so overlapping API calls cannot race on the same files. */
let purgeQueue = Promise.resolve()
function runSerializedPurge(operation) {
  const next = purgeQueue.then(operation, operation)
  purgeQueue = next.then(() => undefined, () => undefined)
  return next
}

/**
 * Delete every trace of a batch of Sessions.
 *
 * Order matters:
 * 1. Archive every member first so ArchivedSessionGate, sub-agent admission and
 *    schedule/message delivery refuse new work while files are disappearing.
 *    Already-archived Sessions are still stopped explicitly because archiveSession
 *    returns early for ids already in its archive set.
 * 2. Stop and wait for idle concurrently against one shared wall-clock deadline
 *    (not a shrinking per-member budget), then release in-memory entries.
 * 3. Remove logs through SessionPersistence.reserveDeletion when the backend
 *    supports deletion (cross-process lock + atomic rename to residue), falling
 *    back to a single root scan and rename+rm otherwise.
 * 4. Only after the logs have been dealt with, detach family members from their
 *    Workspaces and clear archive/pin sets — never unarchive an id whose files remain.
 */
async function purgeBatch(host, rootIds) {
  const registry = host.get('workspaceRegistry')
  const persistence = host.get('sessionPersistence')

  const initialRecords = await sessionHeaders(host)
  const initialChildren = childrenByParent(initialRecords)
  const families = rootIds.map((rootId) => ({
    rootId,
    family: [rootId, ...collectDescendants(initialChildren, rootId)],
    seen: new Set([rootId, ...collectDescendants(initialChildren, rootId)]),
    resolved: initialRecords !== null,
  }))

  const allIds = []
  const allSeen = new Set()
  for (const entry of families) {
    for (const id of entry.family) {
      if (allSeen.has(id)) continue
      allSeen.add(id)
      allIds.push(id)
    }
  }

  // 1. Close admission gates before touching a single file.
  if (registry !== undefined && typeof registry.archiveSession === 'function') {
    await Promise.all(allIds.map((id) => settle(() => registry.archiveSession(id, { stopActivity: true }))))
  }

  // 2. Stop and drain concurrently against one shared deadline.
  const memberStats = new Map()
  const stopAndDrain = async (ids, timeoutMs) => {
    const deadline = Date.now() + Math.max(timeoutMs, 0)
    await Promise.all(ids.map(async (id) => {
      const stopped = await stopActivity(host, registry, id)
      await waitForIdle(host, id, Math.max(0, deadline - Date.now()))
      const released = releaseLiveSession(host, id)
      memberStats.set(id, { stopped, released })
    }))
  }
  await stopAndDrain(allIds, IDLE_TIMEOUT_MS)

  // A parent that was still running can spawn one more child while it drains.
  const lateRecords = await sessionHeaders(host)
  const lateChildren = childrenByParent(lateRecords)
  const lateNew = []
  for (const entry of families) {
    if (lateRecords === null) entry.resolved = false
    for (const id of collectDescendants(lateChildren, entry.rootId)) {
      if (entry.seen.has(id)) continue
      entry.seen.add(id)
      entry.family.push(id)
      if (!allSeen.has(id)) {
        allSeen.add(id)
        allIds.push(id)
        lateNew.push(id)
      }
    }
  }
  if (lateNew.length > 0) await stopAndDrain(lateNew, IDLE_TIMEOUT_MS)

  // Writers close asynchronously after detach; one flush per batch keeps Windows
  // from refusing the unlink of a file that is still held open.
  await settle(() => persistence?.flush?.())

  let reserveMode = persistence !== undefined && typeof persistence.reserveDeletion === 'function'
  if (reserveMode && typeof persistence.capabilities === 'function') {
    try {
      const capabilities = await persistence.capabilities()
      if (capabilities !== null && typeof capabilities === 'object' && capabilities.delete === false) reserveMode = false
    } catch {
      reserveMode = false
    }
  }

  let dirScan = { byId: new Map(), failed: false }
  if (!reserveMode) {
    const root = sessionsRoot(host)
    dirScan = root === undefined ? { byId: new Map(), failed: true } : await mapSessionDirectories(root, allSeen)
  }

  // Per-member directory outcome, computed once even if batch roots overlap.
  const dirOutcome = new Map()
  if (reserveMode) {
    for (const id of allIds) {
      dirOutcome.set(id, await deleteWithReservation(persistence, id))
    }
  } else if (!dirScan.failed) {
    for (const id of allIds) {
      const directories = []
      const leftovers = []
      for (const directory of dirScan.byId.get(id) ?? []) {
        const remaining = await removeDirectory(directory)
        if (remaining === null) directories.push(directory)
        else leftovers.push(remaining)
      }
      dirOutcome.set(id, { deleted: leftovers.length === 0, directories, leftovers, unresolved: false })
    }
  }

  // Only members whose files are actually gone may leave their Workspace
  // accounts, archive/pin sets and projection caches; a failed member stays
  // gated and keeps its cache records consistent with its remaining files.
  const memberClean = (id) => {
    if (!reserveMode && dirScan.failed) return false
    const outcome = dirOutcome.get(id)
    if (outcome === undefined || outcome.deleted === false) return false
    return !Array.isArray(outcome.leftovers) || outcome.leftovers.length === 0
  }
  const cleanIds = allIds.filter((id) => memberClean(id))

  // Storage backups are scanned once for the whole batch, not once per member.
  const backupsById = await removeRecordBackupsById(host, new Set(cleanIds))
  const backupsReported = new Set()
  const results = []

  for (const entry of families) {
    try {
      let directories = []
      let leftovers = []
      let directoriesUnresolved = false
      if (!reserveMode && dirScan.failed) {
        directoriesUnresolved = true
      } else {
        for (const id of entry.family) {
          const outcome = dirOutcome.get(id)
          if (outcome === undefined) {
            directoriesUnresolved = true
            continue
          }
          if (Array.isArray(outcome.directories)) {
            directories = directories.concat(outcome.directories)
            leftovers = leftovers.concat(outcome.leftovers ?? [])
          } else {
            directoriesUnresolved = true
          }
        }
      }
      let workspaces = 0
      if (registry !== undefined) {
        for (const workspace of await listWorkspaces(registry)) {
          for (const id of entry.family) {
            if (!memberClean(id)) continue
            const owns = typeof workspace.accounts === 'function'
              ? Boolean(workspace.accounts(id))
              : Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(id)
            if (!owns || typeof workspace.detachSession !== 'function') continue
            try {
              await workspace.detachSession(id)
              if (id === entry.rootId) workspaces += 1
            } catch {
              // One unwritable Workspace must not block the rest of the cleanup.
            }
          }
        }
        if (typeof registry.unarchiveSession === 'function') {
          for (const id of entry.family) {
            if (memberClean(id)) await settle(() => registry.unarchiveSession(id))
          }
        }
        if (typeof registry.unpinSession === 'function') {
          for (const id of entry.family) {
            if (memberClean(id)) await settle(() => registry.unpinSession(id))
          }
        }
      }
      let cacheRemoved = 0
      for (const id of entry.family) if (memberClean(id) && await forgetProjection(host, id)) cacheRemoved += 1

      let stopped = false
      let released = 0
      for (const id of entry.family) {
        const stat = memberStats.get(id)
        if (stat?.stopped) stopped = true
        if (stat?.released) released += 1
      }

      let backupsRemoved = 0
      for (const id of entry.family) {
        if (backupsReported.has(id)) continue
        backupsReported.add(id)
        backupsRemoved += backupsById.get(id) ?? 0
      }

      results.push({
        ok: true,
        sessionId: entry.rootId,
        descendants: entry.family.length - 1,
        descendantsUnresolved: entry.resolved !== true,
        stopped,
        released,
        workspaces,
        directories,
        directoriesUnresolved,
        leftovers,
        cacheRemoved,
        backupsRemoved,
        cachesScrubbed: 0,
      })
    } catch (error) {
      results.push({ ok: false, sessionId: entry.rootId, error: messageOf(error) })
    }
  }

  scheduleProjectionRecheck(host, cleanIds)

  // Third-party caches are outside the Host contracts; scrub once per batch.
  const cachesScrubbed = await scrubExternalCaches(host, allIds)
  const firstOk = results.find((entry) => entry.ok === true)
  if (firstOk !== undefined) firstOk.cachesScrubbed = cachesScrubbed
  return results
}

function childrenByParent(records) {
  const children = new Map()
  for (const record of records ?? []) {
    const header = record?.header
    const parent = header?.parentSession
    const id = header?.id
    if (header?.origin !== 'subagent') continue
    if (typeof parent !== 'string' || typeof id !== 'string' || parent === id) continue
    const bucket = children.get(parent)
    if (bucket === undefined) children.set(parent, [id])
    else bucket.push(id)
  }
  return children
}

function collectDescendants(children, rootId) {
  const found = []
  const seen = new Set([rootId])
  const queue = [rootId]
  while (queue.length > 0) {
    const current = queue.shift()
    for (const child of children.get(current) ?? []) {
      if (seen.has(child)) continue
      seen.add(child)
      found.push(child)
      queue.push(child)
    }
  }
  return found
}

/**
 * Reserve and delete one stored Session through the persistence backend.
 * A busy write claim (`SessionAlreadyOwnedError`) is retried briefly; the
 * reservation is always released so a failed rename never leaks its lock.
 */
async function deleteWithReservation(persistence, id) {
  for (let attempt = 0; ; attempt += 1) {
    let reservation
    try {
      reservation = await persistence.reserveDeletion(id)
    } catch (error) {
      if (error?.name === 'SessionAlreadyOwnedError' && attempt < DELETE_RETRY_DELAYS_MS.length) {
        await delay(DELETE_RETRY_DELAYS_MS[attempt])
        continue
      }
      return { deleted: false, directories: [], leftovers: [id], error: messageOf(error) }
    }
    let retry = false
    try {
      await reservation.delete()
      const dir = typeof reservation.dir === 'string' ? reservation.dir : undefined
      return { deleted: true, directories: dir === undefined ? [] : [dir], leftovers: [] }
    } catch (error) {
      if (error?.name === 'SessionAlreadyOwnedError' && attempt < DELETE_RETRY_DELAYS_MS.length) retry = true
      else return { deleted: false, directories: [], leftovers: [id], error: messageOf(error) }
    } finally {
      try { await reservation.release() } catch {}
    }
    if (retry) await delay(DELETE_RETRY_DELAYS_MS[attempt])
  }
}

function delay(ms) {
  return new Promise((resolveWait) => setTimeout(resolveWait, ms))
}

/** The Workspace entities, or none while the registry is not started yet. */
async function listWorkspaces(registry) {
  try {
    const workspaces = registry.list()
    return Array.isArray(workspaces) ? workspaces : []
  } catch {
    return []
  }
}

/**
 * Session records from the richest source that answers, or `null`.
 *
 * `sessionQuery` merges the live and persisted corpora but refuses to answer when
 * the two disagree about one Session (`SESSION_QUERY_SOURCE_CONFLICT`);
 * `sessionPersistence.list()` reads the logs alone and therefore always answers.
 */
async function sessionHeaders(host) {
  const query = host.get('sessionQuery')
  if (query !== undefined && typeof query.listSessions === 'function') {
    try {
      const records = await query.listSessions()
      if (Array.isArray(records)) return records
    } catch {
      // Fall through: the persistence listing below still knows the children.
    }
  }
  const persistence = host.get('sessionPersistence')
  if (persistence === undefined || typeof persistence.list !== 'function') return null
  try {
    const records = await persistence.list()
    return Array.isArray(records) ? records : null
  } catch {
    return null
  }
}

/**
 * Remove a Session directory by renaming it to deletion residue first, so it
 * disappears from every path-based lookup in one atomic step before unlinking.
 * Returns `null` when nothing is left on disk, or the path that still holds the
 * files (the quarantine name when `rm` failed after a successful rename).
 */
async function removeDirectory(directory) {
  const residue = `${directory}~deleting-sm-${process.pid.toString(36)}-${(tempWriteSeq += 1).toString(36)}`
  let renamed = false
  try {
    await rename(directory, residue)
    renamed = true
  } catch {
    // Rename can fail on a locked file; fall back to a direct recursive rm.
  }
  try {
    await rm(renamed ? residue : directory, { recursive: true, force: true })
    return null
  } catch {
    // Already-renamed residue is out of session lookups but still occupies disk;
    // report its real path so callers never claim a clean deletion.
    return renamed ? residue : directory
  }
}

/** Ask every `workspace/session-stop` listener to cancel this Session's work. */
async function stopActivity(host, registry, sessionId) {
  if (typeof host.parallel === 'function') {
    try {
      await host.parallel('workspace/session-stop', { sessionId })
      return true
    } catch {
      // Fall back to the registry helper below.
    }
  }
  if (registry === undefined || typeof registry.stopSessionActivity !== 'function') return false
  try {
    await registry.stopSessionActivity(sessionId)
    return true
  } catch {
    return false
  }
}

/**
 * Re-check projection-cache rows after the Session's async dispose flush.
 * `session/disposed` triggers `flushSoft` which can enqueue `table.put` after
 * our `table.delete`; the delayed check removes a resurrected row only when
 * `table.get` confirms it exists. Timers are unref'd so they never hold exit.
 */
function scheduleProjectionRecheck(host, ids) {
  for (const delayMs of CACHE_RECHECK_DELAYS_MS) {
    const timer = setTimeout(() => {
      void recheckProjections(host, ids)
    }, delayMs)
    if (typeof timer.unref === 'function') timer.unref()
  }
}

async function recheckProjections(host, ids) {
  const table = host.get('sessionProjectionCache')?.table
  if (table === undefined || typeof table.get !== 'function' || typeof table.delete !== 'function') return
  for (const id of ids) {
    try {
      if (table.get(id) !== undefined) await table.delete(id)
    } catch {
      // Best effort: a later upkeep sweep also removes orphan rows.
    }
  }
}

/**
 * Scan the sessions root once for every member of a batch.
 * `failed: true` means at least one directory could not be listed, so an empty
 * result for a member must not be reported as "already gone".
 */
async function mapSessionDirectories(root, ids) {
  const resolvedRoot = resolve(root)
  let projects
  try {
    projects = await readdir(resolvedRoot, { withFileTypes: true })
  } catch {
    return { byId: new Map(), failed: true }
  }
  const byId = new Map()
  let failed = false
  for (const project of projects) {
    if (!isDirectoryEntry(project) || isDeletionResidue(project.name)) continue
    const projectPath = resolve(join(resolvedRoot, project.name))
    if (!projectPath.startsWith(resolvedRoot + sep)) continue
    let children
    try {
      children = await readdir(projectPath, { withFileTypes: true })
    } catch {
      failed = true
      continue
    }
    for (const child of children) {
      if (typeof child.name !== 'string' || !ids.has(child.name)) continue
      if (!isDirectoryEntry(child) || isDeletionResidue(child.name)) continue
      const candidate = resolve(join(projectPath, child.name))
      if (!candidate.startsWith(projectPath + sep)) continue
      const bucket = byId.get(child.name)
      if (bucket === undefined) byId.set(child.name, [candidate])
      else bucket.push(candidate)
    }
  }
  return { byId, failed }
}

/**
 * Wait until no listener reports activity for the Session.
 *
 * The registry answers the same `workspace/session-activity` waterfall when it
 * gates archiving, so this is the Host's own definition of "still running". A
 * turn that will not settle inside the timeout is not waited on forever: the
 * deletion proceeds and the turn's writer loses its Session.
 *
 * Returns how long it waited, so a caller with several Sessions to stop can spend
 * one budget across the family instead of one timeout each.
 */
async function waitForIdle(host, sessionId, timeoutMs) {
  if (typeof host.waterfall !== 'function') return 0
  const started = Date.now()
  const deadline = started + Math.max(timeoutMs, 0)
  for (;;) {
    let activity
    try {
      activity = await host.waterfall('workspace/session-activity', { sessionId }, () => [])
    } catch {
      return Date.now() - started
    }
    if (!Array.isArray(activity) || activity.length === 0) return Date.now() - started
    if (Date.now() >= deadline) return Date.now() - started
    await new Promise((resolveWait) => setTimeout(resolveWait, IDLE_POLL_MS))
  }
}

/**
 * Release a live Session through the store entry, mirroring `store.enter()`.
 *
 * `SessionStore` has no public removal method: `enter()` returns a closure that
 * defers detaching while the entry is being announced or appended to by setting
 * `detachRequested = true` (the store then detaches in its `finally` block). Calling
 * `entry.detach()` directly during those phases would tear down an entry that is
 * mid-announcement, so we follow the exact same protocol here.
 */
function releaseLiveSession(host, sessionId) {
  const store = host.get('sessions')?.store
  if (!(store instanceof Map)) return false
  const entry = store.get(sessionId)
  if (entry === undefined || typeof entry.detach !== 'function') return false
  try {
    if (entry.detachRequested === true) return true
    if (entry.announcement === 'dispatching' || entry.appending === true) {
      entry.detachRequested = true
      return true
    }
    entry.detach()
    return true
  } catch {
    return false
  }
}

/**
 * Delete the projection-cache record; the cache has no public delete either.
 *
 * Reports whether a record was actually removed: `table.delete` answers false for
 * a key that was never there, and counting that as a removal would make
 * `cacheRemoved` an attempt count instead of a result.
 */
async function forgetProjection(host, sessionId) {
  const table = host.get('sessionProjectionCache')?.table
  if (table === undefined || typeof table.delete !== 'function') return false
  try {
    return (await table.delete(sessionId)) !== false
  } catch {
    return false
  }
}

/** Run one optional cleanup step; report whether it succeeded. */
async function settle(operation) {
  try {
    await operation()
    return true
  } catch {
    return false
  }
}

/** Read an optional id set; `undefined` when the source cannot answer yet. */
async function readSet(read) {
  try {
    const value = read()
    return Array.isArray(value) ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * The Host's own admission fence, plus a same-origin check.
 *
 * Mirrors the fence the shipped API routes use: ask the connection service
 * first (it knows about trusted LAN hosts and desktop proxy traffic), then
 * refuse a browser-marked cross-site request, then require the Origin — when
 * present — to name this same authority. The desktop shell strips Origin, so a
 * missing Origin is not treated as hostile.
 */
function requestRefusal(host, request) {
  const connection = host.get('connection')
  const gate = connection?.requestRejection
  if (typeof gate === 'function') {
    try {
      const status = gate.call(connection, request)
      if (typeof status === 'number') return status
    } catch {
      return 403
    }
  }
  return sameOrigin(host, request) ? undefined : 403
}

function sameOrigin(host, request) {
  if (request.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = request.headers.origin
  if (typeof origin !== 'string' || origin.length === 0) return true
  const header = request.headers.host
  if (typeof header !== 'string' || header.length === 0) return false
  let url
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  if (url.host.toLowerCase() === header.trim().toLowerCase()) return true
  // Chrome omits the default port from loopback Origins; the names still match.
  const originName = hostName(url.host)
  const headerName = hostName(header)
  if (originName === undefined || headerName === undefined || originName !== headerName) return false
  return url.port === '' && (LOOPBACK.has(headerName) || trustedAuthority(host, header))
}

/** The host part of an `authority` pair, keeping IPv6 brackets. */
function hostName(authority) {
  const value = authority.trim().toLowerCase()
  if (value.startsWith('[')) {
    const end = value.indexOf(']')
    return end < 0 ? undefined : value.slice(0, end + 1)
  }
  const colon = value.lastIndexOf(':')
  return colon < 0 ? value : value.slice(0, colon)
}

/** Whether a deployment declared this authority as trusted (LAN, reverse proxy). */
function trustedAuthority(host, authority) {
  const trusted = host.get('connection')?.trustedHosts
  if (!Array.isArray(trusted)) return false
  const value = authority.trim().toLowerCase()
  const name = hostName(value)
  return trusted.some((entry) => {
    if (typeof entry !== 'string' || entry.trim() === '') return false
    const declared = entry.trim().toLowerCase()
    return declared === value || (name !== undefined && hostName(declared) === name)
  })
}

async function readJsonBody(request, maxBytes) {
  const chunks = []
  let size = 0
  let tooLarge = false
  for await (const chunk of request) {
    size += chunk.length
    if (size > maxBytes) {
      tooLarge = true
      continue
    }
    chunks.push(chunk)
  }
  if (tooLarge) throw new Error('request body too large')
  if (size === 0) return null
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function sendJson(response, status, payload, headers = {}) {
  if (response.writableEnded === true || response.destroyed === true) return
  response.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    ...headers,
  })
  response.end(JSON.stringify(payload))
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
