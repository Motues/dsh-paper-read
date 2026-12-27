/**
 * The paper library's slice of the DSH sidebar: one workspace per paper and
 * the archive state of every paper conversation.
 *
 * DSH 0.4 stores workspace membership by session id and keeps each workspace's
 * directory on its default environment. Any existing session can therefore be
 * attached to its paper group regardless of the cwd recorded in its header,
 * and a session belongs to at most one workspace.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import type { PaperRecord } from '../../shared/domain.js'
import type { Store } from '../library/store.js'
import type { SessionPersistenceLike, WorkspaceLike, WorkspaceRegistryLike } from './chat-contract.js'
import { PAPER_WORKSPACE_TITLE } from './chat-contract.js'
import { truncate } from '../util/util.js'

/** Longest workspace title shown in the harness sidebar. */
const WORKSPACE_TITLE_MAX = 48

/** Canonical paper directory under the shared library root: `workspace/<paperId>` is both the paper workspace and the cwd of its sessions. */
export function paperWorkspaceDir(root: string, paperId: string): string {
  return path.join(root, paperId)
}

export interface PaperWorkspaceDeps {
  store: Store
  log: (message: string, error?: unknown) => void
  registry: () => WorkspaceRegistryLike | undefined
  persistence: () => SessionPersistenceLike | undefined
  sessionIdsOf: (paper: PaperRecord) => string[]
  archivedSet: (paper: PaperRecord) => Set<string>
  /** Dispose a live agent before its session is archived or reset. */
  forget: (sessionId: string) => Promise<void>
}

export interface PaperWorkspaces {
  setArchived(sessionId: string, archived: boolean): Promise<void>
  syncSidebar(enabled: boolean): Promise<void>
  joinGroup(sessionId: string, paper: PaperRecord): Promise<void>
  dropWorkspace(paperId: string): Promise<void>
}

export function createPaperWorkspaces(deps: PaperWorkspaceDeps): PaperWorkspaces {
  const { store, log, sessionIdsOf, archivedSet, forget } = deps
  const getRegistry = deps.registry
  const getPersistence = deps.persistence

  // ── sidebar visibility ───────────────────────────────────────────────────
  /**
   * The harness refuses to open a step on an *archived* session
   * (`archived-session-gate` rejects it as `blocked`). Hiding paper sessions is
   * an archive, so a hidden session is unarchived for the duration of a turn and
   * archived again once the turn settles.
   */
  async function setArchived(sessionId: string, archived: boolean): Promise<void> {
    const registry = getRegistry()
    if (!registry) return
    try {
      if (archived) await registry.archiveSession(sessionId)
      else await registry.unarchiveSession(sessionId)
    } catch (error) {
      log(`${archived ? 'archive' : 'unarchive'} failed: ${sessionId}`, error)
    }
  }

  function workspaceTitle(paper: PaperRecord): string {
    const title = paper.title.replace(/\s+/g, ' ').trim()
    return truncate(title || `论文 ${paper.id.slice(0, 8)}`, WORKSPACE_TITLE_MAX)
  }

  /** Compare directory identities, following junctions/symlinks like DSH does. */
  async function canonicalDir(dir: string): Promise<string> {
    try {
      return await fs.realpath(dir)
    } catch {
      return path.resolve(dir)
    }
  }

  /** Create the paper directory and get (or create) its DSH workspace. */
  async function ensureWorkspace(
    registry: WorkspaceRegistryLike,
    dir: string,
    title: string,
  ): Promise<WorkspaceLike | undefined> {
    try {
      await fs.mkdir(dir, { recursive: true })
    } catch (error) {
      log(`paper workspace create failed: ${dir}`, error)
      return undefined
    }
    try {
      return await registry.create(dir, title)
    } catch (error) {
      log('workspace create failed', error)
      return undefined
    }
  }

  async function deleteWorkspaceAt(dir: string): Promise<void> {
    const registry = getRegistry()
    if (!registry) return
    try {
      const found = await registry.resolveByPath(dir)
      if (found) await registry.delete(found.id)
    } catch (error) {
      log(`workspace delete failed: ${dir}`, error)
    }
  }

  /**
   * DSH 0.4 allows a session in one workspace only. Detach it from any older
   * owner before attaching it to its paper group; the session log is untouched.
   */
  async function detachFromOtherWorkspaces(
    registry: WorkspaceRegistryLike,
    sessionId: string,
    keepId: string,
  ): Promise<void> {
    for (const workspace of registry.list?.() ?? []) {
      if (workspace.id === keepId || !workspace.sessionIds?.includes(sessionId)) continue
      try {
        await workspace.detachSession?.(sessionId)
      } catch (error) {
        log(`workspace detach failed: ${sessionId}`, error)
      }
    }
  }

  /** Whether DSH can attach this session now (a live session or a stored log). */
  async function sessionExists(sessionId: string): Promise<boolean> {
    try {
      return Boolean(await getPersistence()?.stat?.(sessionId))
    } catch {
      return false
    }
  }

  /**
   * v0.1 of the plugin registered an empty "论文阅读" container workspace. DSH
   * 0.4 no longer nests workspaces by directory, so remove that obsolete group
   * once its paper sessions have moved out. Never delete a group still owning
   * sessions.
   */
  async function removeEmptyLegacyRoot(registry: WorkspaceRegistryLike): Promise<void> {
    let entries: WorkspaceLike[]
    try {
      entries = registry.list?.() ?? []
    } catch (error) {
      log('workspace list failed', error)
      return
    }
    const root = await canonicalDir(store.workspaceDir)
    for (const entry of entries) {
      if (entry.title !== PAPER_WORKSPACE_TITLE || (entry.sessionIds?.length ?? 0) > 0) continue
      let dir: string
      try {
        dir = registry.environments.mainDirectory(entry.defaultEnvironmentId)
      } catch {
        continue
      }
      if ((await canonicalDir(dir)) !== root) continue
      try {
        await registry.delete(entry.id)
      } catch (error) {
        log(`legacy workspace delete failed: ${entry.id}`, error)
      }
    }
  }

  async function cleanupStalePaperGroups(
    registry: WorkspaceRegistryLike,
    wanted: ReadonlySet<string>,
  ): Promise<void> {
    let entries: WorkspaceLike[]
    try {
      entries = registry.list?.() ?? []
    } catch (error) {
      log('workspace list failed', error)
      return
    }
    const root = await canonicalDir(store.workspaceDir)
    for (const entry of entries) {
      if (wanted.has(entry.id)) continue
      let dir: string
      try {
        dir = registry.environments.mainDirectory(entry.defaultEnvironmentId)
      } catch {
        continue
      }
      const relative = path.relative(root, await canonicalDir(dir))
      const inside = relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
      if (!inside) continue
      for (const id of entry.sessionIds ?? []) {
        try {
          await registry.archiveSession(id, { stopActivity: true })
        } catch (error) {
          log(`stale session archive failed: ${id}`, error)
        }
      }
      try {
        await registry.delete(entry.id)
      } catch (error) {
        log(`stale workspace delete failed: ${entry.id}`, error)
      }
    }
  }

  async function syncSidebar(enabled: boolean): Promise<void> {
    const registry = getRegistry()
    if (!registry) return
    const papers = store.activePapers()

    if (!enabled) {
      for (const paper of papers) {
        if (!paper.sessionId && (paper.retiredSessions?.length ?? 0) === 0) continue
        for (const id of sessionIdsOf(paper)) {
          try {
            await registry.archiveSession(id)
          } catch (error) {
            // A session with a running turn refuses to be archived; the next
            // sync (after the turn ends) picks it up.
            log(`archive skipped: ${id}`, error)
          }
        }
      }
      for (const paper of papers) await deleteWorkspaceAt(paperWorkspaceDir(store.workspaceDir, paper.id))
      await deleteWorkspaceAt(store.workspaceDir)
      return
    }

    const wanted = new Set<string>()
    for (const paper of papers) {
      const existing: string[] = []
      for (const id of sessionIdsOf(paper)) {
        if (await sessionExists(id)) existing.push(id)
      }
      if (existing.length === 0) continue
      const dir = paperWorkspaceDir(store.workspaceDir, paper.id)
      const group = await ensureWorkspace(registry, dir, workspaceTitle(paper))
      if (!group) continue
      wanted.add(group.id)
      const archived = archivedSet(paper)
      for (const id of existing) {
        // Older plugin releases grouped sessions under the root container and
        // tied membership to the header cwd. DSH 0.4 can move them by id, so
        // keep the conversation and attach it here instead of discarding it.
        await detachFromOtherWorkspaces(registry, id, group.id)
        try {
          await group.attachSession?.(id)
        } catch (error) {
          log(`workspace attach failed: ${id}`, error)
        }
        try {
          if (archived.has(id)) await registry.archiveSession(id)
          else await registry.unarchiveSession(id)
        } catch (error) {
          log(`workspace visibility failed: ${id}`, error)
        }
      }
    }

    await removeEmptyLegacyRoot(registry)
    await cleanupStalePaperGroups(registry, wanted)
  }

  /** Put a session in its paper's workspace group, when the sidebar is on. */
  async function joinGroup(sessionId: string, paper: PaperRecord): Promise<void> {
    if (store.config.paperSessionInSidebar !== true) return
    const registry = getRegistry()
    if (!registry) return
    const dir = paperWorkspaceDir(store.workspaceDir, paper.id)
    const group = await ensureWorkspace(registry, dir, workspaceTitle(paper))
    if (!group) return
    await detachFromOtherWorkspaces(registry, sessionId, group.id)
    try {
      await group.attachSession?.(sessionId)
      if (archivedSet(paper).has(sessionId)) await registry.archiveSession(sessionId)
      else await registry.unarchiveSession(sessionId)
    } catch (error) {
      log('workspace join failed', error)
    }
  }

  async function dropWorkspace(paperId: string): Promise<void> {
    const registry = getRegistry()
    if (!registry) return
    const paper = store.getPaper(paperId)
    const prefix = `pr-${paperId}`
    const ids = new Set<string>(paper ? sessionIdsOf(paper) : [])
    const groups = registry.list?.() ?? []
    // The paper record may already be gone when this runs; recover its ids
    // from the workspaces that could still account them.
    for (const candidate of groups) {
      for (const id of candidate.sessionIds ?? []) {
        if (id === prefix || id.startsWith(`${prefix}-`)) ids.add(id)
      }
    }
    for (const id of ids) {
      await forget(id)
      try {
        await registry.archiveSession(id, { stopActivity: true })
      } catch (error) {
        log(`archive on delete failed: ${id}`, error)
      }
      for (const workspace of registry.list?.() ?? []) {
        if (!workspace.sessionIds?.includes(id)) continue
        try {
          await workspace.detachSession?.(id)
        } catch (error) {
          log(`paper workspace detach failed: ${id}`, error)
        }
      }
    }
    await deleteWorkspaceAt(paperWorkspaceDir(store.workspaceDir, paperId))
    await removeEmptyLegacyRoot(registry)
  }

  return { setArchived, syncSidebar, joinGroup, dropWorkspace }
}
