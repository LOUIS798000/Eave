/**
 * Central runtime state & renderer notification hub.
 *
 * Owns the single ItemStore and ClipboardWatcher instances and provides typed
 * helpers to broadcast changes to the renderer. Every mutation goes through
 * here so there's one path that re-pushes the DTO list.
 */
import { ItemStore } from '../store/ItemStore'
import { ClipboardWatcher } from '../clipboard/ClipboardWatcher'
import { loadSettings, saveSettings } from '../store/settings'
import type { ClipboardItemDto, Settings } from '../../shared/types'
import { MAX_STACK } from '../../shared/types'
import { BrowserWindow, powerMonitor } from 'electron'
import { isStagedTempPath } from '../store/paths'
import { forgetStagedItems, reconcileTempOnStartup } from './stagedTemp'
import { runtime } from './config'
import { ensureMainWindowRevealed, getMainWindow, peekMainWindow, registerClipboardUpdateListener, registerIdleCacheTrimListener, requestPollBoost } from './window'
import { getClipboardOwnerProcessName, getForegroundProcessName, isAppExcluded } from './win32Native'

const store = new ItemStore((removed) => forgetStagedItems(removed))
// Native WM_CLIPBOARDUPDATE drives 0ms capture on Windows; a slow 1500ms
// fallback poll keeps idle main-process timer wakeups minimal while still
// guaranteeing capture if an OS broadcast is ever missed.
const watcher = new ClipboardWatcher(1500, 220)
let pruneTimer: ReturnType<typeof setInterval> | null = null
let wakeTimer: ReturnType<typeof setTimeout> | null = null

function handleSystemSleep(): void {
  watcher.setPaused(true)
}

function handleSystemWake(): void {
  watcher.resyncSignature()
  watcher.setPaused(true)
  // First hover after sleep/unlock otherwise hits a SLOW poll tick and feels
  // laggy. Hold FAST briefly; self-expiring, idle battery behavior unchanged.
  try { requestPollBoost(8000) } catch { /* ignore */ }

  if (wakeTimer !== null) clearTimeout(wakeTimer)
  wakeTimer = setTimeout(() => {
    wakeTimer = null
    watcher.resyncSignature()
    watcher.setPaused(loadSettings().incognito)
  }, 1500)
}

/** Initialize persistence + start the clipboard watcher. */
export function initState(): void {
  store.load()

  // Reconcile staged temp artifacts with the freshly loaded history: files
  // owned by living items survive, everything else (crash orphans, deleted
  // items' leftovers, legacy pre-registry junk) is removed once. This replaces
  // the old wipe-everything cleanTemp() pass. Runs once — milliseconds.
  try {
    reconcileTempOnStartup(store.list())
  } catch (err) {
    console.error('[State] Staged temp reconciliation failed:', err)
  }

  // One-time v0.2.6 upgrade migration: clear unpinned items once & set default historyLimit to 250
  const currentSettings = loadSettings()
  if (!currentSettings.v026UpgradeCleaned) {
    console.log('[State] Executing one-time v0.2.6 upgrade migration: clearing unpinned items & setting historyLimit to 250...')
    store.clearUnpinned()
    saveSettings({ v026UpgradeCleaned: true, historyLimit: 250 })
  } else if (currentSettings.clearUnpinnedOnRestart) {
    store.clearUnpinned()
  }
  store.pruneExpired(loadSettings().autoDeleteHours)

  const isSourceExcluded = (s: Settings): boolean => {
    if (!s.excludedApps || s.excludedApps.length === 0) return false
    return (
      isAppExcluded(getForegroundProcessName(), s.excludedApps) ||
      isAppExcluded(getClipboardOwnerProcessName(), s.excludedApps)
    )
  }

  watcher.start(
    (data, png) => {
      const s = loadSettings()
      if (s.incognito || isSourceExcluded(s)) return
      store.pruneExpired(s.autoDeleteHours)
      if (data.kind === 'image' && png && data.imageId) {
        // Avoid writing orphan PNG files when an identical image is already stored.
        if (!store.hasSignature(data)) {
          store.stageImageBytes(data.imageId, png)
        }
        png = undefined as any
      }
      store.add(data, s.historyLimit)
      pushState.items()
    },
    () => {
      const s = loadSettings()
      if (s.incognito || isSourceExcluded(s)) return
      const win = getMainWindow()
      if (win && !win.isDestroyed()) {
        if (s.showCopyIndicator !== false) {
          peekMainWindow(1350)
        }
        win.webContents.send('ui:copy-flare')
      }
    },
    () => {
      const s = loadSettings()
      return s.incognito || isSourceExcluded(s)
    }
  )
  registerClipboardUpdateListener(() => watcher.nudge())
  registerIdleCacheTrimListener(() => store.trimIdleCaches(16))
  watcher.setPaused(loadSettings().incognito)

  powerMonitor.removeAllListeners('suspend')
  powerMonitor.removeAllListeners('lock-screen')
  powerMonitor.removeAllListeners('resume')
  powerMonitor.removeAllListeners('unlock-screen')

  powerMonitor.on('suspend', handleSystemSleep)
  powerMonitor.on('lock-screen', handleSystemSleep)
  powerMonitor.on('resume', handleSystemWake)
  powerMonitor.on('unlock-screen', handleSystemWake)

  // After a restart-clear, the watcher.start() seeds lastSig from the live
  // clipboard (correct). But if clearUnpinnedOnRestart removed items that are
  // still on the clipboard, the user can re-copy them immediately — this works
  // because start() always re-seeds lastSig fresh from the current clipboard.
  // No extra invalidate() is needed here.

  if (pruneTimer !== null) clearInterval(pruneTimer)
  pruneTimer = setInterval(() => {
    if (runtime.quitting) return
    if (store.pruneExpired(loadSettings().autoDeleteHours)) {
      // Pruned items should be re-capturable if still on the clipboard.
      watcher.resyncSignature()
      pushState.items()
    }
  }, 60_000)
}

export function stopStateTimers(): void {
  if (pruneTimer !== null) {
    clearInterval(pruneTimer)
    pruneTimer = null
  }
}

export function getStore(): ItemStore {
  return store
}

export function getWatcher(): ClipboardWatcher {
  return watcher
}

/** Push updates to all open windows (main window, onboarding window, etc.). */
function send(channel: string, ...args: unknown[]): void {
  if (runtime.quitting) return
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send(channel, ...args)
    }
  }
}

export const pushState = {
  /**
   * Push the item list. `reason` labels WHY so the renderer can react
   * appropriately: 'usage' pushes (drag-out/copy recency bumps) must never
   * trigger the capture copy-indicator flare.
   */
  items(meta?: { reason?: 'usage' | 'capture' }): void {
    const dto: ClipboardItemDto[] = store.toDto()
    send('state:items', dto, meta)
  },
  settings(next: Settings): void {
    send('state:settings', next)
  },
  togglePanel(open?: boolean): void {
    console.log(`[Main] Sending window:toggle event to renderer with open=${open}`)
    if (open !== false) {
      ensureMainWindowRevealed()
    }
    send('window:toggle', open)
  },
  openSettings(): void {
    console.log('[Main] Sending window:open-settings event to renderer')
    ensureMainWindowRevealed()
    send('window:open-settings')
  }
}

/** Re-export for handlers that mutate settings then need to broadcast. */
export { loadSettings, saveSettings }

/**
 * Result of importing dropped files: how many stacks were created and whether
 * any overflow was chunked, so the IPC layer can show an informative toast.
 */
export interface AddFilesResult {
  /** Total number of separate items/stacks created (1 means a single bundle). */
  stacksCreated: number
}

/**
 * Import dropped file paths the same way Explorer Ctrl+C is captured:
 * keep the original paths (and names). Do not copy image bytes into the
 * internal image store — that made drag-out invent a Screenshot filename.
 */
export function addFiles(paths: string[]): AddFilesResult {
  const clean = paths.filter((p) => !isStagedTempPath(p))
  if (clean.length === 0) return { stacksCreated: 0 }

  const limit = loadSettings().historyLimit
  let stacksCreated = 0
  for (let i = 0; i < clean.length; i += MAX_STACK) {
    const chunk = clean.slice(i, i + MAX_STACK)
    store.add({ kind: 'files', paths: chunk }, limit)
    stacksCreated++
  }

  if (stacksCreated > 0) pushState.items({ reason: 'usage' }) // manual drag-in import: never a capture
  return { stacksCreated }
}
