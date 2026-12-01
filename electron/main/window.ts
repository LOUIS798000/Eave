/**
 * The edge panel BrowserWindow.
 *
 * The window is the full *expanded* size and sits at the edge of the stick
 * display's work area. It is transparent and frameless, and is normally
 * click-through (`setIgnoreMouseEvents(true, { forward: false })`) so the
 * desktop stays fully usable. Edge detection does NOT rely on DOM pointer
 * events: the main-process cursor poll (startCursorPoll) reads the OS cursor
 * position directly every tick, which also keeps working during OS file
 * drags — the edge dwell opens the panel and makes the main window
 * interactive, and the drop then lands on the main window.
 *
 * NOTE: this module must NOT import from state.ts to avoid circular dependencies.
 */
import { BrowserWindow, screen, shell, powerMonitor, app } from 'electron'
import { join } from 'node:path'
import koffi from 'koffi'
import { APP_CONFIG } from './config'
import { runtime } from './config'
import { trimWorkingSets } from './memory'
import {
  captureBackdrop,
  captureLiquidDesktopRaw,
  LiveLiquidCapturer,
  type RawLiquidCapture
} from './backdrop'
import {
  armAcrylicLayer,
  destroyAcrylicLayer,
  ensureAcrylicLayer,
  hideAcrylicLayer,
  refreshAcrylicPosition,
  reassertAcrylicOrder,
  setAcrylicTint,
  setAcrylicVisibilityListener,
  showAcrylicLayer,
  syncAcrylicSettledBevel
} from './acrylic'
import { PATHS } from '../store/paths'
import { MAIN_STRINGS, resolveMainLanguageCode } from '../../src/i18n/mainStrings'
import { computeStickBounds } from './geometry'
import {
  resolvePanelWidth,
  resolveStickWindowWidth,
  resolveTopPanelHeight
} from '../../shared/panelSize'
import { WorkAreaCache } from './workAreaCache'
import { probeSeamAware, isNearProximity, type SeamTickState } from './stickProbe'
import { loadSettings, saveSettings } from '../store/settings'
import {
  isFullscreenAppActive,
  registerFullscreenActiveListener,
  registerFullscreenChangeListener,
  fullscreenDiagnostics,
  recheckFullscreenNow
} from './fullscreen'
import { isCursorHidden, isNonDragMouseButtonDown } from './win32Native'
import { noteUiMotion, trimThumbnailCache } from './thumbnailCache'
import { diag, diagEnabled } from './diag'

type RegisterWindowMessageFn = (lpString: string) => number
type SetWindowLongPtrFn = (hWnd: number | bigint, nIndex: number, dwNewLong: number | bigint) => number | bigint
type GetWindowLongPtrFn = (hWnd: number | bigint, nIndex: number) => number | bigint
type ClipboardListenerFn = (hWnd: number | bigint) => number
type GetForegroundWindowFn = () => number | bigint
type SetForegroundWindowFn = (hWnd: number | bigint) => boolean
type BoolHwndPtrFn = (hWnd: number | bigint) => boolean
type SetWindowPosPtrFn = (
  hWnd: number | bigint,
  hWndInsertAfter: number | bigint,
  x: number,
  y: number,
  cx: number,
  cy: number,
  uFlags: number
) => boolean
type SetWindowDisplayAffinityFn = (hWnd: number | bigint, dwAffinity: number) => boolean
type GetWindowDisplayAffinityFn = (hWnd: number | bigint, pdwAffinity: [number]) => boolean

let registerWindowMessageFn: RegisterWindowMessageFn | null = null
let setWindowLongPtrFn: SetWindowLongPtrFn | null = null
let getWindowLongPtrFn: GetWindowLongPtrFn | null = null
let addClipboardFormatListenerFn: ClipboardListenerFn | null = null
let removeClipboardFormatListenerFn: ClipboardListenerFn | null = null
let getForegroundWindowFn: GetForegroundWindowFn | null = null
let setForegroundWindowFn: SetForegroundWindowFn | null = null
let isWindowFn: BoolHwndPtrFn | null = null
let isWindowVisibleFn: BoolHwndPtrFn | null = null
let isIconicFn: BoolHwndPtrFn | null = null
let setWindowPosFn: SetWindowPosPtrFn | null = null
let setWindowDisplayAffinityFn: SetWindowDisplayAffinityFn | null = null
let getWindowDisplayAffinityFn: GetWindowDisplayAffinityFn | null = null

if (process.platform === 'win32') {
  try {
    const user32 = koffi.load('user32.dll')
    registerWindowMessageFn = user32.func('uint32 RegisterWindowMessageA(const char *lpString)') as RegisterWindowMessageFn
    try {
      setWindowLongPtrFn = user32.func('intptr_t SetWindowLongPtrW(uintptr_t hWnd, int nIndex, intptr_t dwNewLong)') as SetWindowLongPtrFn
    } catch {
      setWindowLongPtrFn = user32.func('intptr_t SetWindowLongW(uintptr_t hWnd, int nIndex, intptr_t dwNewLong)') as SetWindowLongPtrFn
    }
    try {
      getWindowLongPtrFn = user32.func('intptr_t GetWindowLongPtrW(uintptr_t hWnd, int nIndex)') as GetWindowLongPtrFn
    } catch {
      getWindowLongPtrFn = user32.func('intptr_t GetWindowLongW(uintptr_t hWnd, int nIndex)') as GetWindowLongPtrFn
    }
    try {
      addClipboardFormatListenerFn = user32.func('bool AddClipboardFormatListener(uintptr_t hWnd)') as ClipboardListenerFn
      removeClipboardFormatListenerFn = user32.func('bool RemoveClipboardFormatListener(uintptr_t hWnd)') as ClipboardListenerFn
    } catch (err) {
      console.error('[Window] Failed to load clipboard listener APIs:', err)
    }
    try {
      getForegroundWindowFn = user32.func('uintptr_t GetForegroundWindow()') as GetForegroundWindowFn
      setForegroundWindowFn = user32.func('bool SetForegroundWindow(uintptr_t hWnd)') as SetForegroundWindowFn
      isWindowFn = user32.func('bool IsWindow(uintptr_t hWnd)') as BoolHwndPtrFn
      isWindowVisibleFn = user32.func('bool IsWindowVisible(uintptr_t hWnd)') as BoolHwndPtrFn
      isIconicFn = user32.func('bool IsIconic(uintptr_t hWnd)') as BoolHwndPtrFn
      setWindowPosFn = user32.func(
        'bool SetWindowPos(uintptr_t hWnd, uintptr_t hWndInsertAfter, int X, int Y, int cx, int cy, uint32 uFlags)'
      ) as SetWindowPosPtrFn
      setWindowDisplayAffinityFn = user32.func(
        'bool SetWindowDisplayAffinity(uintptr_t hWnd, uint32 dwAffinity)'
      ) as SetWindowDisplayAffinityFn
      getWindowDisplayAffinityFn = user32.func(
        'bool GetWindowDisplayAffinity(uintptr_t hWnd, _Out_ uint32 *pdwAffinity)'
      ) as GetWindowDisplayAffinityFn
    } catch (err) {
      console.error('[Window] Failed to load foreground-window APIs:', err)
    }
  } catch (err) {
    console.error('[Window] Failed to load user32 functions via koffi:', err)
  }
}

const GWL_EXSTYLE = -20
const WS_EX_NOACTIVATE = 0x08000000
const WS_EX_TRANSPARENT = 0x00000020
const WS_EX_TOOLWINDOW = 0x00000080
const WS_EX_APPWINDOW = 0x00040000
const SWP_NOSIZE = 0x0001
const SWP_NOMOVE = 0x0002
const SWP_NOZORDER = 0x0004
const SWP_NOACTIVATE = 0x0010
const SWP_FRAMECHANGED = 0x0020
const WDA_NONE = 0x00000000
const WDA_EXCLUDEFROMCAPTURE = 0x00000011
/** Wait >= 2–3 DWM frames after flipping WDA 0 -> 0x11 so GDI never self-captures. */
const WDA_SETTLE_MS = 72

let wdaAppliedAtMs = 0

/**
 * Query the authoritative OS display affinity of `win` directly via Win32
 * `GetWindowDisplayAffinity` (<2µs). Electron's `showInactive()` resets window
 * display affinity back to `WDA_NONE`, so we must NEVER trust a JS boolean cache.
 */
function isExcludedFromCapture(win: BrowserWindow | null): boolean {
  if (process.platform !== 'win32' || !win || win.isDestroyed() || !getWindowDisplayAffinityFn) {
    return false
  }
  const hwnd = getHwnd(win)
  if (!hwnd) return false
  try {
    const out: [number] = [0]
    if (!getWindowDisplayAffinityFn(hwnd, out)) return false
    return (out[0] >>> 0) === WDA_EXCLUDEFROMCAPTURE
  } catch {
    return false
  }
}

/**
 * Toggle Win10 2004+ / Win11 `WDA_EXCLUDEFROMCAPTURE` so DWM skips Eave during
 * real-time desktop sampling (allowing 30 FPS Liquid Glass refraction of moving
 * videos/windows beneath Eave without flickering or self-capture feedback).
 * Always re-checks real OS affinity and never falls back to `WDA_MONITOR` (0x1).
 */
function setExcludeFromCapture(win: BrowserWindow | null, exclude: boolean): { ok: boolean; changed: boolean } {
  if (!win || win.isDestroyed()) {
    wdaAppliedAtMs = 0
    return { ok: !exclude, changed: false }
  }
  if (process.platform !== 'win32' || !setWindowDisplayAffinityFn || !getWindowDisplayAffinityFn) {
    wdaAppliedAtMs = 0
    return { ok: !exclude, changed: false }
  }
  const hwnd = getHwnd(win)
  if (!hwnd) return { ok: !exclude, changed: false }
  const currentlyExcluded = isExcludedFromCapture(win)
  if (exclude === currentlyExcluded) {
    return { ok: true, changed: false }
  }
  try {
    const ok = !!setWindowDisplayAffinityFn(hwnd, exclude ? WDA_EXCLUDEFROMCAPTURE : WDA_NONE)
    if (!ok) return { ok: false, changed: false }
    if (exclude) {
      const verified = isExcludedFromCapture(win)
      if (!verified) return { ok: false, changed: false }
      wdaAppliedAtMs = Date.now()
      return { ok: true, changed: true }
    }
    wdaAppliedAtMs = 0
    return { ok: true, changed: true }
  } catch (err) {
    console.warn('[Window] SetWindowDisplayAffinity failed:', err)
    return { ok: false, changed: false }
  }
}

function getHwnd(win: BrowserWindow | null): number | bigint {
  if (!win || win.isDestroyed()) return 0
  const handleBuf = win.getNativeWindowHandle()
  return process.arch === 'x64' ? handleBuf.readBigUInt64LE(0) : handleBuf.readUInt32LE(0)
}

/**
 * True when the window currently hit-tests as click-through at the OS level.
 *
 * This is the authority on whether the user can click the panel — the
 * `interactive` flag below is only our intent. They can drift apart (a display
 * reconfiguration, a DWM/z-order reset, or a throw in the middle of
 * setInteractive after the flag was already flipped), which shows up as "the
 * shelf opens but nothing on it responds".
 */
function isClickThrough(win: BrowserWindow | null): boolean {
  if (process.platform !== 'win32' || !win || win.isDestroyed() || !getWindowLongPtrFn) return false
  const hwnd = getHwnd(win)
  if (!hwnd) return false
  try {
    return (Number(getWindowLongPtrFn(hwnd, GWL_EXSTYLE)) & WS_EX_TRANSPARENT) !== 0
  } catch {
    return false
  }
}

/**
 * Applies Win32 WS_EX_NOACTIVATE style so clicking anywhere on the panel (buttons, cards, empty space)
 * never steals OS window/keyboard focus from the currently active application.
 */
export function applyNoActivateStyle(win: BrowserWindow | null, enable: boolean): void {
  if (process.platform !== 'win32' || !win || win.isDestroyed() || !getWindowLongPtrFn || !setWindowLongPtrFn) return
  try {
    const hwnd = getHwnd(win)
    if (!hwnd) return
    const currentExStyle = Number(getWindowLongPtrFn(hwnd, GWL_EXSTYLE))
    const newExStyle = enable
      ? (currentExStyle | WS_EX_NOACTIVATE)
      : (currentExStyle & ~WS_EX_NOACTIVATE)
    if (newExStyle !== currentExStyle) {
      setWindowLongPtrFn(hwnd, GWL_EXSTYLE, newExStyle)
      setWindowPosFn?.(
        hwnd,
        0,
        0,
        0,
        0,
        0,
        SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED
      )
    }
  } catch (err) {
    console.error('[Window] Failed to apply WS_EX_NOACTIVATE:', err)
  }
}

/**
 * Marks the overlay with Win32 WS_EX_TOOLWINDOW (and clears WS_EX_APPWINDOW)
 * so Alt+Tab, Task View, and screen-capture window pickers treat it as an
 * auxiliary overlay rather than a regular desktop application window.
 */
export function applyToolWindowStyle(win: BrowserWindow | null): void {
  if (process.platform !== 'win32' || !win || win.isDestroyed() || !getWindowLongPtrFn || !setWindowLongPtrFn) return
  try {
    const hwnd = getHwnd(win)
    if (!hwnd) return
    const currentExStyle = Number(getWindowLongPtrFn(hwnd, GWL_EXSTYLE))
    const newExStyle = (currentExStyle | WS_EX_TOOLWINDOW) & ~WS_EX_APPWINDOW
    if (newExStyle !== currentExStyle) {
      setWindowLongPtrFn(hwnd, GWL_EXSTYLE, newExStyle)
      setWindowPosFn?.(
        hwnd,
        0,
        0,
        0,
        0,
        0,
        SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED
      )
    }
  } catch (err) {
    console.error('[Window] Failed to apply WS_EX_TOOLWINDOW:', err)
  }
}

/**
 * Surface the overlay window without ever stealing OS foreground focus.
 * Applies `WS_EX_NOACTIVATE` + `WS_EX_TOOLWINDOW` *before* `showInactive()`
 * and re-verifies them afterwards so a focusable Win32 HWND never briefly
 * surfaces in an activatable state.
 */
function showOverlayWindowInactive(win: BrowserWindow): void {
  if (win.isDestroyed()) return
  applyNoActivateStyle(win, true)
  applyToolWindowStyle(win)
  win.showInactive()
  win.setAlwaysOnTop(true, 'screen-saver')
  win.setSkipTaskbar(true)
  applyNoActivateStyle(win, true)
  applyToolWindowStyle(win)
}

/**
 * Safely resize/move a non-resizable frameless Electron window on Windows.
 * Unlocking `resizable` around `setBounds` prevents Electron's fractional-DPI
 * fixed-size clamp from ignoring or drifting custom width/height changes.
 */
function applyWindowBounds(bounds: { x: number; y: number; width: number; height: number }): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  const target = {
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: Math.max(1, Math.round(bounds.width)),
    height: Math.max(1, Math.round(bounds.height))
  }
  const cur = mainWindow.getBounds()
  if (cur.x === target.x && cur.y === target.y && cur.width === target.width && cur.height === target.height) {
    return
  }
  try {
    mainWindow.setMinimumSize(1, 1)
    mainWindow.setResizable(true)
    mainWindow.setBounds(target)
    mainWindow.setResizable(false)
  } catch {
    try { mainWindow.setBounds(target) } catch { /* ignore */ }
  }
}

const onTaskbarCreatedListeners: Array<() => void> = []
export function registerTaskbarCreatedListener(fn: () => void): void {
  onTaskbarCreatedListeners.push(fn)
}

const onClipboardUpdateListeners: Array<() => void> = []
export function registerClipboardUpdateListener(fn: () => void): void {
  onClipboardUpdateListeners.push(fn)
}

const onIdleCacheTrimListeners: Array<() => void> = []
export function registerIdleCacheTrimListener(fn: () => void): void {
  onIdleCacheTrimListeners.push(fn)
}

const WM_CLIPBOARDUPDATE = 0x031D

export const PANEL_WIDTH = 384
/** Visual width of the blade when collapsed (only used by the renderer). */
export const COLLAPSED_WIDTH = 0

let mainWindow: BrowserWindow | null = null
let interactive = false
export let previewActive = false

export let currentHotZoneWidth = 3
export let currentStickDisplayId: number | undefined

let staleIdConsecutiveCount = 0

/**
 * Stick-display work area cache (versioned, last-known-good).
 * Rebuilds automatically when the stick display id changes - this is the fix
 * for "switched monitors in Settings but edge detection kept listening to
 * the old screen". See workAreaCache.ts for the full contract.
 */
const workAreaCache = new WorkAreaCache((displayId) => {
  const all = screen.getAllDisplays()
  const stick = all.find(d => d.id === displayId) ?? screen.getPrimaryDisplay()
  return stick?.workArea ? { displayId: stick.id, workArea: stick.workArea } : null
})

/** Force a cache re-read (display topology events). */
export function updateCachedWorkArea(): void {
  workAreaCache.refresh(currentStickDisplayId)
}

export function setHotZoneWidth(width: number): void {
  currentHotZoneWidth = width
}

export function setStickDisplayId(id: number | undefined): void {
  currentStickDisplayId = id
  workAreaCache.refresh(id)
}

export function getMainWindow(): BrowserWindow | null {
  return mainWindow
}

/** Send only while the panel has a live, settled renderer frame. */
export function sendToMainWindow(channel: string, ...args: unknown[]): boolean {
  if (!mainWindow || mainWindow.isDestroyed()) return false
  const contents = mainWindow.webContents
  if (contents.isDestroyed() || contents.isLoadingMainFrame()) return false
  try {
    contents.send(channel, ...args)
    return true
  } catch {
    // A frame can be disposed between the checks above and send(). Renderer
    // hydration obtains the current state once its replacement frame is ready.
    return false
  }
}

/** True when the window currently accepts mouse clicks (blade is "open"). */
export function isInteractive(): boolean {
  return interactive
}

/**
 * Foreground memory for shelf search + paste.
 *
 * The shelf normally never takes OS focus, so paste (Ctrl+V to "whatever is
 * focused") just works. Typing in search REQUIRES focus, which moves the
 * foreground to Eave. To keep the user's flow (click item -> lands in
 * their app), the main process notes which window was in front at open time
 * and again at search-engage time (when WE cannot yet be foreground, so the
 * reading is guaranteed correct), and hands focus back — verified — before
 * any paste or release. Proven rule from trace diagnosis: native
 * style/focusability writes disturb the foreground, so the verified handoff
 * is always the LAST focus-affecting act, and redundant native writes are
 * skipped via focusabilityApplied.
 */
let lastExternalForeground: number | bigint = 0
/**
 * Last focusability actually applied via native calls (avoids redundant writes).
 * Initialized to `false` to match `createWindow({ focusable: false })` — using
 * `null` previously caused the very first hover-close to fire a spurious
 * `setFocusable(false)` + `SetForegroundWindow()` focus bounce.
 */
let focusabilityApplied: boolean = false

function hwndNumber(h: number | bigint): number {
  try {
    return Number(h)
  } catch {
    return 0
  }
}

function hwndHex(h: number | bigint): string {
  try {
    return `0x${Number(h).toString(16)}`
  } catch {
    return '0x0'
  }
}

/** Diagnostic probe: logs the foreground window at a named checkpoint. */
export function traceFg(tag: string): void {
  try {
    if (process.platform !== 'win32' || !getForegroundWindowFn) return
    const fg = getForegroundWindowFn()
    console.log(`[FocusTrace] ${tag} fg=${fg ? hwndHex(fg) : 'none'}`)
  } catch { /* ignore */ }
}

/** Record the foreground window unless it is our own. Last-wins. */
export function captureExternalForeground(): void {
  if (process.platform !== 'win32' || !getForegroundWindowFn) return
  try {
    const fg = getForegroundWindowFn()
    if (!fg || hwndNumber(fg) === 0) return
    const self = getHwnd(mainWindow)
    if (self && hwndNumber(fg) === hwndNumber(self)) return
    lastExternalForeground = fg
    console.log(`[Focus] captured external foreground=${hwndHex(fg)} (self=${self ? hwndHex(self) : 'none'})`)
  } catch { /* ignore */ }
}

/** True when OUR window currently holds the OS foreground (search typing). */
export function holdsOwnForeground(): boolean {
  if (process.platform !== 'win32' || !getForegroundWindowFn) return false
  if (!mainWindow || mainWindow.isDestroyed()) return false
  try {
    const fg = getForegroundWindowFn()
    const self = getHwnd(mainWindow)
    return !!fg && !!self && hwndNumber(fg) === hwndNumber(self)
  } catch {
    return false
  }
}

/** Read the current foreground window (0 when none). */
function currentFg(): number | bigint {
  try {
    if (process.platform !== 'win32' || !getForegroundWindowFn) return 0
    return getForegroundWindowFn() ?? 0
  } catch {
    return 0
  }
}

/** True for a usable (non-zero) window handle. */
function usableHwnd(h: number | bigint): boolean {
  return !!h && hwndNumber(h) !== 0
}

/** True when a remembered external HWND is still alive, visible, and not minimized. */
function isRestorableForegroundTarget(h: number | bigint): boolean {
  if (!usableHwnd(h)) return false
  try {
    if (isWindowFn && !isWindowFn(h)) return false
    if (isWindowVisibleFn && !isWindowVisibleFn(h)) return false
    // Never yank a minimized window (e.g. a fullscreen game minimized via Alt+Tab/Win+D)
    // back into the foreground during focus handoff.
    if (isIconicFn && isIconicFn(h)) return false
    return true
  } catch {
    return true
  }
}

/**
 * Pure guard for non-paste foreground release retries: if the OS foreground
 * has already moved to *another* external application (e.g. a game activated
 * by an automation tool or Alt+Tab), abort immediately rather than yanking
 * focus back to an older `lastExternalForeground` handle.
 */
export function shouldAbortForegroundRestore(
  beforeHwnd: number,
  targetHwnd: number,
  selfHwnd: number,
  abortIfOtherExternalActive: boolean
): boolean {
  if (!abortIfOtherExternalActive) return false
  if (!beforeHwnd) return false
  if (selfHwnd && beforeHwnd === selfHwnd) return false
  return beforeHwnd !== targetHwnd
}

/**
 * Verified handoff to an explicit target: attempt SetForegroundWindow, then
 * CONFIRM the foreground actually moved (Windows can refuse transiently).
 * Retries with small sleeps. Resolves true only when the target is
 * foreground afterwards.
 */
export async function restoreFgAwaited(
  target: number | bigint,
  tag: string,
  options?: { abortIfOtherExternalActive?: boolean }
): Promise<boolean> {
  if (process.platform !== 'win32' || !setForegroundWindowFn || !getForegroundWindowFn) {
    return false
  }
  if (!isRestorableForegroundTarget(target)) {
    console.log(`[Focus] ${tag}: target unavailable or minimized, skipping restore`)
    return false
  }
  const abortOnOtherExternal = Boolean(options?.abortIfOtherExternalActive)
  const targetNum = hwndNumber(target)
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      if (!isRestorableForegroundTarget(target)) return false
      const before = getForegroundWindowFn()
      const beforeNum = hwndNumber(before)
      if (beforeNum && beforeNum === targetNum) {
        return true
      }
      if (shouldAbortForegroundRestore(beforeNum, targetNum, hwndNumber(getHwnd(mainWindow)), abortOnOtherExternal)) {
        console.log(
          `[Focus] ${tag} attempt ${attempt}: foreground already moved to external ` +
          `${hwndHex(before)}, aborting restore to ${hwndHex(target)}`
        )
        return false
      }
      const ok = !!setForegroundWindowFn(target)
      await new Promise((r) => setTimeout(r, 30))
      const fg = getForegroundWindowFn()
      const verified = !!fg && hwndNumber(fg) === targetNum
      console.log(
        `[Focus] ${tag} attempt ${attempt}: setFg=${ok} verified=${verified} ` +
        `before=${before ? hwndHex(before) : 'none'} after=${fg ? hwndHex(fg) : 'none'} ` +
        `target=${hwndHex(target)}`
      )
      if (verified) return true
    } catch (err) {
      console.error(`[Focus] ${tag} attempt ${attempt} threw:`, err)
    }
  }
  console.log(`[Focus] ${tag} FAILED all attempts`)
  return false
}

/**
 * Verified handoff to the captured app. Thin wrapper over restoreFgAwaited.
 */
export function restoreExternalFocusAwaited(): Promise<boolean> {
  return restoreFgAwaited(lastExternalForeground, 'restore')
}

/**
 * Uniform pre-send rule for every paste path (search or normal).
 *
 * Clipboard content is ALWAYS written before this runs, so nothing is lost.
 * Returns a settle delay in ms when Ctrl+V may be sent, or -1 when the
 * foreground is unrecoverably ours — the caller must then toast instead of
 * firing blind (silent mis-paste is the only unforgivable outcome).
 * - Foreground already correct (normal flow, or user moved on themselves):
 *   return the standard delay, zero focus work.
 * - Foreground is us (search flow): drop focusability, verified handoff,
 *   longer settle on success, -1 on failure.
 */
export async function resolvePasteTarget(normalDelayMs: number): Promise<number> {
  if (process.platform !== 'win32') return normalDelayMs
  try {
    if (!holdsOwnForeground()) return normalDelayMs
    setWindowFocusable(false)
    const restored = await restoreExternalFocusAwaited()
    console.log(`[Focus] paste resolve restored=${restored}`)
    return restored ? 140 : -1
  } catch {
    return normalDelayMs
  }
}

/**
 * Toggle whether the panel swallows pointer events.
 *
 * - interactive=false (collapsed) -> click-through: Windows passes ALL mouse
 *   clicks to apps beneath. Edge detection is done by the main-process cursor
 *   poll (startCursorPoll), which reads screen.getCursorScreenPoint() directly,
 *   so no mouse-event forwarding is needed.
 * - interactive=true  (expanded) -> normal interactive window: the black blade
 *   captures all clicks.
 */
let gcTimer: ReturnType<typeof setTimeout> | null = null
let idleCacheTimer: ReturnType<typeof setTimeout> | null = null
let memoryTrimTimer: ReturnType<typeof setTimeout> | null = null

/**
 * Release transient, cheaply rebuildable desktop snapshot buffers and trim
 * main-process caches after 45s of panel inactivity (no working-set page-out,
 * zero reopen hitch).
 */
const IDLE_CACHE_RELEASE_MS = 45_000

/**
 * How long the panel must stay closed before asking Windows to page out the
 * Chromium working sets. 10 minutes keeps active work sessions warm in RAM
 * (zero page-fault hitching when reopening every couple of minutes) while still
 * reclaiming physical memory during genuine idle periods.
 * EAVE_MEMORY_TRIM_MS=0 disables it.
 */
const MEMORY_TRIM_DELAY_MS = (() => {
  const raw = Number(process.env.EAVE_MEMORY_TRIM_MS)
  return Number.isFinite(raw) && raw >= 0 ? raw : 600_000
})()

function cancelIdleCacheRelease(): void {
  if (idleCacheTimer !== null) {
    clearTimeout(idleCacheTimer)
    idleCacheTimer = null
  }
}

function scheduleIdleCacheRelease(): void {
  cancelIdleCacheRelease()
  idleCacheTimer = setTimeout(() => {
    idleCacheTimer = null
    if (runtime.quitting || interactive || previewActive) return
    liquidBackdropCache = null
    backdropCache = null
    try { trimThumbnailCache(24) } catch { /* ignore */ }
    for (const listener of onIdleCacheTrimListeners) {
      try { listener() } catch { /* ignore */ }
    }
  }, IDLE_CACHE_RELEASE_MS)
  idleCacheTimer.unref?.()
}

function cancelMemoryTrim(): void {
  if (memoryTrimTimer !== null) {
    clearTimeout(memoryTrimTimer)
    memoryTrimTimer = null
  }
}

function scheduleMemoryTrim(): void {
  if (MEMORY_TRIM_DELAY_MS <= 0) return
  cancelMemoryTrim()
  memoryTrimTimer = setTimeout(() => {
    memoryTrimTimer = null
    if (runtime.quitting || interactive || previewActive) return
    // Never page out a visible secondary window (onboarding, etc.). Retry
    // after the normal delay once it has been closed.
    const secondaryVisible = BrowserWindow.getAllWindows().some(
      (w) => w !== mainWindow && !w.isDestroyed() && w.isVisible()
    )
    if (secondaryVisible) {
      scheduleMemoryTrim()
      return
    }
    const trimmed = trimWorkingSets()
    if (trimmed > 0) console.log(`[Memory] Trimmed idle working sets for ${trimmed} process(es)`)
  }, MEMORY_TRIM_DELAY_MS)
  // Never keep the process alive just for a cleanup timer.
  memoryTrimTimer.unref?.()
}

/* ── Frost backdrop ─────────────────────────────────────────────────────
 * The blade paints a downscaled screenshot of whatever sits behind it. The
 * snapshot is taken while the panel is fully retracted (nothing of ours on
 * screen), cached, and replayed on the next open, so opening never waits on a
 * capture and never photographs its own blade.
 */
type BackdropPayload = { url: string; width: number; height: number }

let backdropCache: BackdropPayload | null = null
let liquidBackdropCache: (RawLiquidCapture & { capturedAt: number }) | null = null
let backdropTimer: ReturnType<typeof setTimeout> | null = null
/** Guard against re-capturing the same rectangle in a burst of edge entries. */
let lastCaptureKey = ''
let lastCaptureAt = 0
const CAPTURE_MIN_INTERVAL_MS = 400

function computeLiquidCaptureBounds(winBounds: { x: number; y: number; width: number; height: number }): {
  x: number
  y: number
  width: number
  height: number
} {
  const settings = loadSettings()
  const display = screen.getDisplayMatching(winBounds)
  const area = display?.workArea ?? display?.bounds ?? winBounds
  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))

  if (settings.stickPosition === 'top') {
    const targetW = Math.min(area.width, Math.max(winBounds.width + 240, 1280))
    const targetH = Math.min(area.height, Math.max(winBounds.height + 100, 340))
    const centerX = winBounds.x + winBounds.width * 0.5
    const x = Math.round(clamp(centerX - targetW * 0.5, area.x, area.x + area.width - targetW))
    const y = Math.round(clamp(winBounds.y, area.y, area.y + area.height - targetH))
    return { x, y, width: Math.round(targetW), height: Math.round(targetH) }
  }

  const targetW = Math.min(area.width, Math.max(winBounds.width + 180, 560))
  const x =
    settings.stickPosition === 'right'
      ? Math.round(area.x + area.width - targetW)
      : Math.round(area.x)
  return {
    x,
    y: Math.round(area.y),
    width: Math.round(targetW),
    height: Math.round(area.height)
  }
}

/**
 * Capture crisp raw desktop pixels immediately before surfacing the panel so
 * Liquid Glass always refracts the exact current desktop/window behind Eave
 * (even when the user switches from Frosted to Liquid inside Settings or
 * resizes the panel wider/taller).
 */
function captureFreshLiquidBackdrop(minIntervalMs = 240): void {
  if (!mainWindow || mainWindow.isDestroyed() || interactive) return
  const settings = loadSettings()
  if (settings.glassStyle !== 'liquid') {
    liquidBackdropCache = null
    return
  }
  const now = Date.now()
  if (liquidBackdropCache && now - liquidBackdropCache.capturedAt < minIntervalMs) {
    return
  }
  const b = mainWindow.getBounds()
  if (b.width < 8 || b.height < 8) return
  try {
    const t0 = Date.now()
    const region = computeLiquidCaptureBounds(b)
    const raw = captureLiquidDesktopRaw(region)
    const dt = Date.now() - t0
    if (dt >= 15) diag('slow', `captureLiquidDesktopRaw ${dt}ms ${region.width}x${region.height}`)
    if (raw) {
      liquidBackdropCache = { ...raw, capturedAt: now }
    }
  } catch (err) {
    console.warn('[Main] Liquid desktop capture failed:', err)
  }
}

function pushLiquidBackdrop(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  const settings = loadSettings()
  if (settings.glassStyle !== 'liquid') {
    sendToMainWindow('window:liquid-backdrop', null)
    return
  }
  const cached = liquidBackdropCache
  if (!cached) {
    sendToMainWindow('window:liquid-backdrop', null)
    return
  }
  const b = mainWindow.getBounds()
  sendToMainWindow('window:liquid-backdrop', {
    rgba: cached.rgba,
    pixelWidth: cached.pixelWidth,
    pixelHeight: cached.pixelHeight,
    captureX: cached.captureX,
    captureY: cached.captureY,
    captureWidth: cached.captureWidth,
    captureHeight: cached.captureHeight,
    windowX: b.x,
    windowY: b.y,
    windowWidth: b.width,
    windowHeight: b.height
  })
}

/* ── Live Liquid Glass (~30 FPS real-time optical stream) ───────────────
 * When `glassStyle === 'liquid'` AND `frostLive === true`, Eave applies Win32
 * `WDA_EXCLUDEFROMCAPTURE` while the panel is open and samples the live desktop
 * beneath the window at ~30 FPS via a reusable zero-allocation GDI capturer.
 * Stationary desktops short-circuit on a 192-sample dirty hash (0 IPC / 0 draw);
 * closing the panel stops the timer, releases GDI handles, and clears WDA.
 */
const LIVE_LIQUID_INTERVAL_MS = 33
const liveLiquidCapturer = new LiveLiquidCapturer()
let liveLiquidTimer: ReturnType<typeof setTimeout> | null = null
let liveLiquidRunning = false
let liveLiquidForceNext = false
let liveLiquidUnchangedStreak = 0

/**
 * Adaptive polling interval for live Liquid Glass capture:
 *  - Active motion (video/window movement): ~30 FPS (33ms, backing off only if capture is slow).
 *  - Stationary desktop: smoothly steps down to 80ms -> 160ms, cutting idle GDI CPU by ~80%
 *    while snapping back to 33ms on the very first changed frame.
 */
export function computeLiveLiquidNextDelay(captureMs: number, unchangedStreak: number): number {
  const base = captureMs > 12 ? Math.min(66, LIVE_LIQUID_INTERVAL_MS + captureMs) : LIVE_LIQUID_INTERVAL_MS
  if (unchangedStreak >= 15) return Math.max(base, 160)
  if (unchangedStreak >= 6) return Math.max(base, 80)
  return base
}

function wantsLiveLiquidGlass(settings = loadSettings()): boolean {
  return settings.glassStyle === 'liquid' && (settings.frostLive ?? true)
}

/**
 * Compute the desktop rectangle to sample for live 30 FPS Liquid Glass.
 * Pads non-flush edges outward by 28 DIP so outward Fresnel rim reflections and
 * luminance-adaptive interface probes always sample real surrounding desktop
 * pixels instead of clamping at the blade boundary.
 */
function computeLiveLiquidBounds(winBounds: { x: number; y: number; width: number; height: number }): {
  x: number
  y: number
  width: number
  height: number
} {
  const settings = loadSettings()
  const display = screen.getDisplayMatching(winBounds)
  const area = display?.bounds ?? display?.workArea ?? winBounds
  const pad = 28
  const padL = settings.stickPosition === 'left' ? 0 : pad
  const padR = settings.stickPosition === 'right' ? 0 : pad
  const padT = settings.stickPosition === 'top' ? 0 : pad
  const padB = pad
  const x1 = Math.max(area.x, winBounds.x - padL)
  const y1 = Math.max(area.y, winBounds.y - padT)
  const x2 = Math.min(area.x + area.width, winBounds.x + winBounds.width + padR)
  const y2 = Math.min(area.y + area.height, winBounds.y + winBounds.height + padB)
  return {
    x: Math.round(x1),
    y: Math.round(y1),
    width: Math.max(8, Math.round(x2 - x1)),
    height: Math.max(8, Math.round(y2 - y1))
  }
}

function stopLiveLiquidStream(): void {
  if (liveLiquidTimer !== null) {
    clearTimeout(liveLiquidTimer)
    liveLiquidTimer = null
  }
  liveLiquidRunning = false
  liveLiquidForceNext = false
  liveLiquidUnchangedStreak = 0
  liveLiquidCapturer.dispose()
  if (mainWindow && !mainWindow.isDestroyed()) {
    setExcludeFromCapture(mainWindow, false)
  } else {
    wdaAppliedAtMs = 0
  }
}

function scheduleLiveLiquidTick(delayMs: number, force = false): void {
  if (!liveLiquidRunning) return
  if (force) liveLiquidForceNext = true
  if (liveLiquidTimer !== null) {
    clearTimeout(liveLiquidTimer)
  }
  liveLiquidTimer = setTimeout(runLiveLiquidTick, Math.max(0, delayMs))
  liveLiquidTimer.unref?.()
}

function runLiveLiquidTick(): void {
  liveLiquidTimer = null
  if (!liveLiquidRunning || runtime.quitting || !interactive || !mainWindow || mainWindow.isDestroyed()) {
    stopLiveLiquidStream()
    return
  }
  if (!wantsLiveLiquidGlass()) {
    stopLiveLiquidStream()
    return
  }
  // Authoritative OS anti-self-capture guard: if Electron's `showInactive()` or
  // a DWM transition ever cleared WDA_EXCLUDEFROMCAPTURE, re-apply it and wait
  // for DWM to commit exclusion before reading the desktop — preventing any
  // feedback blur/white-wash loop.
  if (!isExcludedFromCapture(mainWindow)) {
    const res = setExcludeFromCapture(mainWindow, true)
    if (!res.ok) {
      stopLiveLiquidStream()
      return
    }
    scheduleLiveLiquidTick(WDA_SETTLE_MS, true)
    return
  }
  const sinceApplied = Date.now() - wdaAppliedAtMs
  if (sinceApplied < WDA_SETTLE_MS) {
    scheduleLiveLiquidTick(WDA_SETTLE_MS - sinceApplied, true)
    return
  }
  const force = liveLiquidForceNext
  liveLiquidForceNext = false
  const b = mainWindow.getBounds()
  let dt = 0
  if (b.width >= 8 && b.height >= 8) {
    const t0 = Date.now()
    const region = computeLiveLiquidBounds(b)
    const frame = liveLiquidCapturer.capture(region, force)
    dt = Date.now() - t0
    if (diagEnabled && dt >= 18) diag('slow', `liveLiquidCapture ${dt}ms ${region.width}x${region.height}`)
    if (frame === 'unchanged') {
      liveLiquidUnchangedStreak = Math.min(30, liveLiquidUnchangedStreak + 1)
    } else if (frame) {
      liveLiquidUnchangedStreak = 0
      liquidBackdropCache = { ...frame, capturedAt: Date.now() }
      sendToMainWindow('window:liquid-backdrop', {
        rgba: frame.rgba,
        pixelWidth: frame.pixelWidth,
        pixelHeight: frame.pixelHeight,
        captureX: frame.captureX,
        captureY: frame.captureY,
        captureWidth: frame.captureWidth,
        captureHeight: frame.captureHeight,
        windowX: b.x,
        windowY: b.y,
        windowWidth: b.width,
        windowHeight: b.height
      })
    } else {
      liveLiquidUnchangedStreak = Math.min(30, liveLiquidUnchangedStreak + 1)
    }
  }
  // Adaptive cadence: ~30 FPS during motion, gently backing off on stationary desktops.
  const nextDelay = computeLiveLiquidNextDelay(dt, liveLiquidUnchangedStreak)
  scheduleLiveLiquidTick(nextDelay)
}

function startLiveLiquidStream(initialDelayMs = LIVE_LIQUID_INTERVAL_MS, forceFirst = true): boolean {
  if (runtime.quitting || !interactive || !mainWindow || mainWindow.isDestroyed()) return false
  if (!wantsLiveLiquidGlass()) {
    stopLiveLiquidStream()
    return false
  }
  const res = setExcludeFromCapture(mainWindow, true)
  if (!res.ok) {
    // OS declined WDA_EXCLUDEFROMCAPTURE: stay safely on the pre-open snapshot
    // instead of risking a self-capture feedback loop.
    stopLiveLiquidStream()
    return false
  }
  const wasRunning = liveLiquidRunning
  liveLiquidRunning = true
  liveLiquidUnchangedStreak = 0
  if (forceFirst) liveLiquidCapturer.resetDirty()
  // Whenever affinity just transitioned 0 -> 0x11 on a visible window, wait for
  // DWM to finish 2–3 frames without our window before grabbing live pixels.
  const safeDelay = res.changed ? Math.max(initialDelayMs, WDA_SETTLE_MS) : initialDelayMs
  if (!wasRunning || forceFirst || res.changed) {
    scheduleLiveLiquidTick(safeDelay, forceFirst)
  }
  return true
}

function refreshBackdrop(force = false): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  // The blade is on screen while interactive; capturing now would grab it.
  if (interactive) return
  const settings = loadSettings()
  // Skip synchronous GDI screen capture + PNG encode (15–50ms main-thread stall)
  // whenever frost is disabled OR live Windows.UI.Composition glass is active
  // (the renderer hides `.blade-frost` completely in live mode).
  if ((settings.frostIntensity ?? 1) <= 0 || (settings.frostLive ?? false)) {
    backdropCache = null
    return
  }
  const b = mainWindow.getBounds()
  if (b.width < 8 || b.height < 8) return
  const isLiquid = settings.glassStyle === 'liquid'
  const key = `${b.x},${b.y},${b.width},${b.height}|${isLiquid ? 'liquid' : 'frosted'}`
  if (!force && key === lastCaptureKey && Date.now() - lastCaptureAt < CAPTURE_MIN_INTERVAL_MS) {
    return
  }
  lastCaptureKey = key
  lastCaptureAt = Date.now()
  try {
    const captureStart = Date.now()
    const url = captureBackdrop({ x: b.x, y: b.y, width: b.width, height: b.height }, isLiquid)
    const captureMs = Date.now() - captureStart
    // Synchronous GDI grab + PNG encode on the main thread. Measured 15–50ms,
    // so it must never run inside the cursor poll tick (see the arm handler).
    if (captureMs >= 15) diag('slow', `captureBackdrop ${captureMs}ms ${b.width}x${b.height}`)
    backdropCache = url ? { url, width: b.width, height: b.height } : null
    if (!backdropCache) console.warn('[Main] Frost backdrop unavailable')
  } catch (err) {
    console.warn('[Main] Frost backdrop refresh failed:', err)
  }
}

function scheduleBackdropRefresh(delayMs: number): void {
  if (backdropTimer !== null) clearTimeout(backdropTimer)
  backdropTimer = setTimeout(() => {
    backdropTimer = null
    refreshBackdrop()
  }, delayMs)
  backdropTimer.unref?.()
}

/** Re-take the frost snapshot now (only meaningful while the panel is closed). */
export function refreshBackdropNow(): void {
  refreshBackdrop(true)
}

/* ── Live acrylic frost ─────────────────────────────────────────────────
 * An opt-in layer of real system acrylic sitting directly behind the blade
 * (see acrylic.ts). Unlike the snapshot above it follows the desktop while the
 * panel is open; the cost is a second (empty) window and grayscale text, so it
 * only runs when `frostLive` is on.
 */
let frostShowTimer: ReturnType<typeof setTimeout> | null = null

function cancelFrostShow(): void {
  if (frostShowTimer !== null) {
    clearTimeout(frostShowTimer)
    frostShowTimer = null
  }
}

/**
 * Bring the live glass up now.
 *
 * Normally the renderer's first `window:blade-rect` report does this (see
 * `setAcrylicBladeRect`): it is the only side that knows the shape the blade is
 * painting, so the glass can appear on that shape from the first frame of the
 * open animation. This function stays as the safety net for a renderer that
 * never reports, and as the re-raise after the open animation settles.
 */
function showLiveFrost(): void {
  cancelFrostShow()
  if (!interactive || !mainWindow || mainWindow.isDestroyed()) return
  const settings = loadSettings()
  if (!(settings.frostLive ?? false) || settings.glassStyle === 'liquid') return
  // Reports visibility back through the listener registered below, which is
  // what actually releases the renderer's translucent sheet.
  showAcrylicLayer(mainWindow)
}

/** Renderer says the open animation has settled (see showLiveFrost). */
export function onPanelCollapsed(): void {
  diag('main', 'panel-collapsed')
  cancelFrostShow()
  cancelOneShotLiquidSnapshot()
  hideAcrylicLayer()
  stopLiveLiquidStream()
  if (!interactive && !hiddenByFullscreen && !hiddenByUser) {
    scheduleIdleHide(380)
  }
}

export function onPanelExpanded(): void {
  diag('main', 'panel-expanded')
  showLiveFrost()
  syncAcrylicSettledBevel()
  if (interactive && wantsLiveLiquidGlass() && !liveLiquidRunning) {
    startLiveLiquidStream(WDA_SETTLE_MS, false)
  }
}

let oneShotLiquidTimer: ReturnType<typeof setTimeout> | null = null

function cancelOneShotLiquidSnapshot(): void {
  if (oneShotLiquidTimer !== null) {
    clearTimeout(oneShotLiquidTimer)
    oneShotLiquidTimer = null
  }
}

/**
 * When the user switches from Frosted -> Liquid Glass in Snapshot mode while
 * the Settings blade is open, briefly exclude the window via WDA to capture a
 * clean single frame behind it so the switch takes effect immediately.
 */
function captureOneShotLiquidSnapshotWhenOpen(): void {
  cancelOneShotLiquidSnapshot()
  if (!mainWindow || mainWindow.isDestroyed() || !interactive) return
  const wda = setExcludeFromCapture(mainWindow, true)
  if (!wda.ok) return
  const delay = wda.changed ? WDA_SETTLE_MS : Math.max(0, WDA_SETTLE_MS - (Date.now() - wdaAppliedAtMs))
  oneShotLiquidTimer = setTimeout(() => {
    oneShotLiquidTimer = null
    if (!mainWindow || mainWindow.isDestroyed() || !interactive) return
    const cur = loadSettings()
    if (cur.glassStyle !== 'liquid') return
    try {
      if (isExcludedFromCapture(mainWindow)) {
        const b = mainWindow.getBounds()
        if (b.width >= 8 && b.height >= 8) {
          const region = computeLiquidCaptureBounds(b)
          const raw = captureLiquidDesktopRaw(region)
          if (raw) {
            liquidBackdropCache = { ...raw, capturedAt: Date.now() }
            pushLiquidBackdrop()
          }
        }
      }
    } catch (err) {
      console.warn('[Main] One-shot liquid snapshot failed:', err)
    } finally {
      if (!wantsLiveLiquidGlass()) {
        setExcludeFromCapture(mainWindow, false)
      }
    }
  }, delay)
  oneShotLiquidTimer.unref?.()
}

/** Turn the live layer on/off to match the current settings. */
export function applyFrostMode(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  // One announcement path for "the glass is / is not on screen". The renderer
  // keeps an opaque sheet until `true` arrives and snaps back to opaque the
  // instant `false` does, so the two layers can never disagree.
  setAcrylicVisibilityListener((visible) => sendToMainWindow('window:frost-live', visible))
  const settings = loadSettings()
  const style = settings.glassStyle === 'liquid' ? 'liquid' : 'frosted'
  // Liquid Glass renders true Snell's-law refraction + 5-band chromatic
  // dispersion + SDF specular lighting directly in the renderer over raw
  // desktop pixels (preserving ClearType LCD text without a flat DWM blur sheet).
  // When `frostLive` is enabled in Liquid Glass mode, `startLiveLiquidStream`
  // drives ~30 FPS live sampling via WDA_EXCLUDEFROMCAPTURE.
  const liveAcrylic = (settings.frostLive ?? false) && (settings.frostIntensity ?? 1) > 0 && style !== 'liquid'
  if (!liveAcrylic) {
    cancelFrostShow()
    destroyAcrylicLayer()
    if (wantsLiveLiquidGlass(settings)) {
      cancelOneShotLiquidSnapshot()
      if (interactive) {
        pushLiquidBackdrop()
        startLiveLiquidStream(WDA_SETTLE_MS, true)
      }
    } else {
      stopLiveLiquidStream()
      if (interactive && style === 'liquid') {
        if (liquidBackdropCache) {
          pushLiquidBackdrop()
        } else {
          captureOneShotLiquidSnapshotWhenOpen()
        }
      } else {
        cancelOneShotLiquidSnapshot()
        if (interactive) sendToMainWindow('window:liquid-backdrop', null)
      }
    }
    return
  }
  cancelOneShotLiquidSnapshot()
  stopLiveLiquidStream()
  if (interactive) sendToMainWindow('window:liquid-backdrop', null)
  setAcrylicTint(settings.frostIntensity ?? 1, style)
  void ensureAcrylicLayer(mainWindow).then((win) => {
    if (!win) return
    if (interactive) {
      showAcrylicLayer(mainWindow)
      syncAcrylicSettledBevel()
    }
  })
}

function pushBackdrop(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  const b = mainWindow.getBounds()
  const cached = backdropCache
  if (!cached || cached.width !== b.width || cached.height !== b.height) {
    // Geometry changed since the snapshot: skip the frost for this open and
    // refresh once the panel closes again.
    sendToMainWindow('window:backdrop', null)
    return
  }
  sendToMainWindow('window:backdrop', cached)
}

/** Push the intended hit-test state onto the OS window. Cheap and idempotent. */
function applyMouseState(value: boolean): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (value) {
    mainWindow.setIgnoreMouseEvents(false)
    // Verify at the Win32 exStyle level: if WS_EX_TRANSPARENT lingered after a
    // hide/showInactive or display/fullscreen transition, clear it directly and
    // flush DWM's hit-test cache with SWP_FRAMECHANGED.
    if (process.platform === 'win32' && isClickThrough(mainWindow) && getWindowLongPtrFn && setWindowLongPtrFn) {
      try {
        const hwnd = getHwnd(mainWindow)
        if (hwnd) {
          const cur = Number(getWindowLongPtrFn(hwnd, GWL_EXSTYLE))
          const cleared = cur & ~WS_EX_TRANSPARENT
          if (cleared !== cur) {
            setWindowLongPtrFn(hwnd, GWL_EXSTYLE, cleared)
            setWindowPosFn?.(
              hwnd,
              0,
              0,
              0,
              0,
              0,
              SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED
            )
          }
        }
      } catch { /* ignore */ }
    }
  } else {
    mainWindow.setIgnoreMouseEvents(true, { forward: false })
  }
}

/** True while mainWindow is hidden specifically because a fullscreen game/app is active. */
let hiddenByFullscreen = false
/** True while mainWindow is hidden because the shelf is closed & idle (cursor poll stays active). */
let hiddenByIdle = false
/** True when the user explicitly hid the panel via setVisible(false). */
let hiddenByUser = false
/** True when display-metrics-changed occurred during fullscreen and reposition must wait until exit. */
let pendingRepositionAfterFullscreen = false
/** True while the user explicitly opened Eave via global hotkey or tray during fullscreen. */
let manualOverrideInFullscreen = false
let fullscreenHideTimer: ReturnType<typeof setTimeout> | null = null
let idleHideTimer: ReturnType<typeof setTimeout> | null = null

function cancelFullscreenHideTimer(): void {
  if (fullscreenHideTimer !== null) {
    clearTimeout(fullscreenHideTimer)
    fullscreenHideTimer = null
  }
}

function cancelIdleHideTimer(): void {
  if (idleHideTimer !== null) {
    clearTimeout(idleHideTimer)
    idleHideTimer = null
  }
}

/**
 * Hide the transparent overlay once the shelf is fully retracted and idle.
 * Keeping an always-on-top HWND visible while collapsed makes screenshot tools
 * (WeChat, Snipaste, PixPin, Windows Snipping Tool) auto-snap to Eave's
 * invisible rectangle and wastes DWM compositing bandwidth.
 */
function scheduleIdleHide(delayMs = 380): void {
  cancelIdleHideTimer()
  if (runtime.quitting || interactive || previewActive || hiddenByFullscreen || hiddenByUser) return
  idleHideTimer = setTimeout(() => {
    idleHideTimer = null
    if (runtime.quitting || interactive || previewActive || hiddenByFullscreen || hiddenByUser) return
    if (!mainWindow || mainWindow.isDestroyed()) return
    cancelFrostShow()
    hideAcrylicLayer()
    stopLiveLiquidStream()
    if (mainWindow.isVisible()) {
      try {
        // Hide *before* dropping topmost so the window never briefly drops into
        // the top of the normal Z-order stack above a game or fullscreen app.
        mainWindow.hide()
        mainWindow.setAlwaysOnTop(false)
      } catch { /* ignore */ }
    }
    hiddenByIdle = true
    if (loadSettings().glassStyle !== 'liquid') {
      liquidBackdropCache = null
    }
    diag('main', 'window hidden while idle')
  }, delayMs)
  idleHideTimer.unref?.()
}

function resetEdgePollTracking(): void {
  lastEdgeState = false
  _seamState = {}
  _lastSentX = -9999
  _lastSentY = -9999
}

/**
 * Surface the idle-hidden overlay instantaneously (~1–2ms via showInactive)
 * whenever the user approaches the trigger edge, opens the shelf, or triggers
 * a transient edge indicator (copy flare / location hint).
 */
function exitIdleHide(autoRehideMs?: number): boolean {
  if (runtime.quitting || hiddenByFullscreen || hiddenByUser) return false
  if (!mainWindow || mainWindow.isDestroyed()) return false
  if (!manualOverrideInFullscreen && loadSettings().suppressInFullscreen && recheckFullscreenNow()) {
    enterFullscreenSuppression()
    return false
  }
  cancelIdleHideTimer()
  if (hiddenByIdle || !mainWindow.isVisible() || mainWindow.isMinimized()) {
    // Capture clean desktop pixels right BEFORE surfacing the hidden window.
    captureFreshLiquidBackdrop(220)
    hiddenByIdle = false
    try {
      if (mainWindow.isMinimized()) mainWindow.restore()
      showOverlayWindowInactive(mainWindow)
    } catch { /* ignore */ }
  }
  if (autoRehideMs && autoRehideMs > 0 && !interactive) {
    scheduleIdleHide(autoRehideMs)
  }
  return true
}

/**
 * Briefly surface the idle-hidden window for transient edge visuals (copy
 * confirmation tab, edge location hint) without disturbing fullscreen games.
 */
export function peekMainWindow(durationMs = 1200): void {
  if (runtime.quitting || hiddenByFullscreen || hiddenByUser) return
  if (loadSettings().suppressInFullscreen && recheckFullscreenNow()) return
  exitIdleHide(interactive ? undefined : Math.max(300, durationMs))
}

/** Ensure mainWindow is surfaced before programmatic open (tray / shortcut). */
export function ensureMainWindowRevealed(): void {
  cancelIdleHideTimer()
  hiddenByUser = false
  if (hiddenByFullscreen) {
    revealForManualToggle()
    return
  }
  exitIdleHide()
}

/**
 * Hide and de-elevate the overlay while a fullscreen game/video owns the screen.
 * Keeping a visible `screen-saver` WS_EX_TOPMOST window over an exclusive D3D
 * game forces DWM recomposition and can repeatedly Alt-Tab / kick the game back
 * to the desktop.
 */
function enterFullscreenSuppression(): void {
  if (runtime.quitting || manualOverrideInFullscreen) return
  if (!mainWindow || mainWindow.isDestroyed()) return
  cancelFullscreenHideTimer()
  cancelIdleHideTimer()
  cancelFrostShow()
  hideAcrylicLayer()
  stopLiveLiquidStream()
  if (interactive) {
    interactive = false
  }
  if (focusabilityApplied || holdsOwnForeground()) {
    try {
      applyNoActivateStyle(mainWindow, true)
      if (process.platform !== 'win32') mainWindow.setFocusable(false)
    } catch { /* ignore */ }
    focusabilityApplied = false
  }
  sendToMainWindow('window:toggle', false)
  applyMouseState(false)
  resetEdgePollTracking()
  hiddenByIdle = false
  if (mainWindow.isVisible()) {
    try {
      mainWindow.hide()
      mainWindow.setAlwaysOnTop(false)
      hiddenByFullscreen = true
      diag('main', 'window hidden for fullscreen protection')
    } catch { /* ignore */ }
  } else {
    hiddenByFullscreen = true
  }
}

/** Resume edge detection silently once the fullscreen app exits or loses focus. */
function exitFullscreenSuppression(): void {
  cancelFullscreenHideTimer()
  if (!hiddenByFullscreen) {
    if (pendingRepositionAfterFullscreen && !runtime.quitting && mainWindow && !mainWindow.isDestroyed()) {
      pendingRepositionAfterFullscreen = false
      repositionWindow()
    }
    return
  }
  hiddenByFullscreen = false
  resetEdgePollTracking()
  updateCachedWorkArea()
  if (runtime.quitting || !mainWindow || mainWindow.isDestroyed()) return
  // Stay cleanly idle-hidden until the user actually hovers or toggles Eave,
  // so exiting a game never flashes an invisible topmost rectangle on screen.
  if (!interactive && !hiddenByUser) {
    hiddenByIdle = true
  }
  if (pendingRepositionAfterFullscreen) {
    pendingRepositionAfterFullscreen = false
    repositionWindow()
  }
  requestPollBoost(3000)
  scheduleBackdropRefresh(500)
  diag('main', 'fullscreen suppression cleared (idle-hidden ready)')
}

/** Re-evaluate suppression immediately when the user toggles suppressInFullscreen in Settings. */
export function syncFullscreenSuppression(): void {
  const settings = loadSettings()
  if (!settings.suppressInFullscreen) {
    exitFullscreenSuppression()
    return
  }
  if (recheckFullscreenNow()) {
    enterFullscreenSuppression()
  } else {
    exitFullscreenSuppression()
  }
}

/**
 * Called by explicit user actions (global toggle hotkey) so the user can still
 * deliberately summon Eave even over a fullscreen app.
 */
export function revealForManualToggle(): void {
  cancelFullscreenHideTimer()
  cancelIdleHideTimer()
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (interactive) return
  hiddenByUser = false
  if (hiddenByFullscreen || hiddenByIdle || !mainWindow.isVisible() || mainWindow.isMinimized() || recheckFullscreenNow()) {
    if (hiddenByFullscreen || recheckFullscreenNow()) {
      manualOverrideInFullscreen = true
    }
    captureFreshLiquidBackdrop(220)
    hiddenByFullscreen = false
    hiddenByIdle = false
    if (mainWindow.isMinimized()) mainWindow.restore()
    showOverlayWindowInactive(mainWindow)
  }
}

export function setInteractive(value: boolean): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (value && !manualOverrideInFullscreen) {
    const settings = loadSettings()
    if (settings.suppressInFullscreen && (hiddenByFullscreen || recheckFullscreenNow())) {
      // Block late hover-dwell race after a fullscreen game took over.
      diag('main', 'blocked setInteractive(true) during fullscreen')
      enterFullscreenSuppression()
      return
    }
  }
  if (value === interactive) {
    // Same intent as last time — but the OS-level style is what actually
    // decides whether clicks land, and it can drift on its own. Re-asserting
    // it costs one Win32 call, so a repeated setInteractive(true) from the
    // renderer's self-heal path repairs the window instead of being swallowed.
    applyMouseState(value)
    return
  }
  if (value) {
    // Capture fresh desktop pixels BEFORE flipping interactive=true / showing the
    // window (handles both idle-hidden opens and fast reopens while retracted).
    captureFreshLiquidBackdrop(260)
  }
  interactive = value
  diag('main', `setInteractive ${value}`)
  // Open starts here; hold main-thread thumbnail decodes off its frames.
  noteUiMotion()
  if (value) {
    cancelFullscreenHideTimer()
    cancelIdleHideTimer()
    const currentSettings = loadSettings()
    const liveLiquid = wantsLiveLiquidGlass(currentSettings)
    if (hiddenByIdle || !mainWindow.isVisible() || mainWindow.isMinimized()) {
      hiddenByIdle = false
      hiddenByUser = false
      try {
        if (mainWindow.isMinimized()) mainWindow.restore()
        applyNoActivateStyle(mainWindow, true)
        applyToolWindowStyle(mainWindow)
        mainWindow.showInactive()
      } catch { /* ignore */ }
    }
    // Hand the renderer the fresh pre-open snapshot on Frame 0 so there is zero
    // blank frame while WDA exclusion settles for the live 30 FPS stream.
    pushBackdrop()
    pushLiquidBackdrop()

    // Live glass: armed here, shown by the renderer's first shape report so it
    // is drawn on the rounded shape the blade is actually painting (not on the
    // rectangle of its window). This timer is only a safety net for a missed
    // report — it is deliberately late, because showing a stale rect while the
    // blade is still growing is what used to flash a grey rectangle.
    cancelFrostShow()
    if ((currentSettings.frostLive ?? false) && currentSettings.glassStyle !== 'liquid') {
      armAcrylicLayer(mainWindow)
      frostShowTimer = setTimeout(showLiveFrost, 700)
      frostShowTimer.unref?.()
    }

    // Panel is open: disable click-through so user can interact.
    // Remember who is in front BEFORE any search typing can steal focus.
    captureExternalForeground()
    // Cancel any pending idle GC: collecting during the open animation is
    // what made fast reopen-after-close hitch. The next close re-arms it.
    if (gcTimer !== null) {
      clearTimeout(gcTimer)
      gcTimer = null
    }
    cancelIdleCacheRelease()
    cancelMemoryTrim()
    // Use 'screen-saver' level to stay above fullscreen apps (YouTube fullscreen, games, etc.)
    // 'floating' (HWND_TOPMOST) can be pushed behind by fullscreen D3D/browser windows.
    mainWindow.setAlwaysOnTop(true, 'screen-saver')
    mainWindow.setSkipTaskbar(true)
    applyNoActivateStyle(mainWindow, true)
    applyToolWindowStyle(mainWindow)
    // Apply click-through removal LAST so none of the z-order/style writes above
    // can re-introduce or stale WS_EX_TRANSPARENT hit-testing.
    applyMouseState(true)

    // CRITICAL: Apply WDA_EXCLUDEFROMCAPTURE *AFTER* `showInactive()` and style
    // updates — Electron's `showInactive()` resets Win32 display affinity to 0.
    if (liveLiquid) {
      startLiveLiquidStream(WDA_SETTLE_MS, true)
    } else {
      stopLiveLiquidStream()
    }
  } else {
    // Panel is closed: full click-through, no forwarding needed.
    manualOverrideInFullscreen = false
    cancelFrostShow()
    hideAcrylicLayer()
    stopLiveLiquidStream()
    applyMouseState(false)
    if (focusabilityApplied || holdsOwnForeground()) {
      setWindowFocusable(false)
    }
    const inFullscreenNow = recheckFullscreenNow()
    const settings = loadSettings()
    if (!inFullscreenNow) {
      // Do NOT re-assert `screen-saver` topmost while retracting to idle-hide:
      // the panel is closing and will hide in 380ms, and raising topmost here
      // can race with a game / fullscreen app regaining focus.
      mainWindow.setSkipTaskbar(true)
      applyNoActivateStyle(mainWindow, true)
      applyToolWindowStyle(mainWindow)
      // Once the 289ms retraction animation settles, hide the overlay HWND so
      // no invisible topmost rectangle lingers on screen for screenshot tools.
      scheduleIdleHide(380)
    } else if (settings.suppressInFullscreen) {
      // Let the close retraction animation finish, then hide completely so
      // fullscreen games get uninterrupted DirectFlip / Exclusive presentation.
      cancelFullscreenHideTimer()
      fullscreenHideTimer = setTimeout(() => {
        fullscreenHideTimer = null
        if (!interactive && !manualOverrideInFullscreen && loadSettings().suppressInFullscreen && recheckFullscreenNow()) {
          enterFullscreenSuppression()
        }
      }, 360)
      fullscreenHideTimer.unref?.()
    } else {
      scheduleIdleHide(380)
    }

    // Trigger gentle idle GC only after 15s of rest and when main heap is elevated,
    // avoiding a full mark-sweep pause right when the user reopens the panel.
    if (global.gc) {
      if (gcTimer !== null) clearTimeout(gcTimer)
      gcTimer = setTimeout(() => {
        gcTimer = null
        if (!interactive && global.gc && process.memoryUsage().heapUsed > 48 * 1024 * 1024) {
          try { global.gc() } catch { /* ignore */ }
        }
      }, 15_000)
      gcTimer.unref?.()
    }
    scheduleIdleCacheRelease()
    scheduleMemoryTrim()
    // Refresh the frost snapshot once the close animation has retracted the
    // blade — this is the only moment the desktop behind it is unobstructed.
    if (!inFullscreenNow) {
      scheduleBackdropRefresh(500)
    }
  }
}

export function setPreviewMode(active: boolean): void {
  // Before the guard: the renderer sends setPreviewMode(false) at the start
  // of every close (setOpen(false)), so this is also the close-motion signal.
  noteUiMotion()
  if (previewActive === active) return
  previewActive = active
  repositionWindow()
  if (!active && !interactive && !hiddenByFullscreen && !hiddenByUser) {
    scheduleIdleHide(380)
  }
}

/**
 * Adaptive cursor poll — two-speed design to minimise battery drain.
 *
 * Problem: a fixed 16ms setInterval fires 60× per second, permanently
 * preventing Intel Core Ultra CPUs from entering deep C-states (C6/C7/C8)
 * that save 2–3W each. During idle browsing (panel closed, cursor far from
 * edge) there is zero useful work being done at 60Hz.
 *
 * Solution: run at SLOW speed (150ms on battery, 80ms on AC) when the panel
 * is closed and the cursor is not within PROXIMITY_PX of the edge. Switch to
 * FAST speed (16ms) the moment the cursor approaches within PROXIMITY_PX.
 * Switch back to SLOW after SLOW_COOLDOWN_MS of no edge-proximity.
 *
 * This reduces timer wake-ups by 5–10× during idle browsing while keeping
 * panel open/close responsiveness completely unchanged (human reaction time
 * is ~150ms, so a SLOW tick of 150ms is imperceptible).
 */

/** Full-speed poll when edge is near. */
const POLL_FAST_MS = 16
/** Battery-power slow poll (panel closed, cursor far). */
const POLL_SLOW_BATTERY_MS = 100
/** AC-power slow poll (panel closed, cursor far). */
const POLL_SLOW_AC_MS = 75
/** After leaving proximity, stay in fast mode for this long before throttling. */
const SLOW_COOLDOWN_MS = 1500

let cursorPollTimer: ReturnType<typeof setInterval> | null = null
let heartbeatTimer: ReturnType<typeof setInterval> | null = null
let lastEdgeState = false
let heartbeatPaused = false

/** Whether the poll is currently running in fast (16ms) mode. */
let _pollFast = false
/**
 * Cold-start / wake boost deadline (epoch ms). While `Date.now()` is before
 * this, the poll stays FAST even with the cursor far from the edge. Covers
 * the first hover after launch/restart/wake, which otherwise hits a SLOW
 * tick (75/100ms) + dwell and feels like lag. Steady-state adaptive behavior
 * is unchanged once the window expires.
 */
let _boostUntilMs = 0
/** Timestamp of when the cursor last left the proximity zone. */
let _lastProximityExitMs = 0

/**
 * Hold the cursor poll at full speed for `durationMs`. Used once at launch
 * and after system wake. Bounded and self-expiring: after the deadline the
 * adaptive SLOW/FAST logic resumes exactly as before, so idle battery cost
 * is unchanged (one ~8s FAST window per launch/wake).
 */
export function requestPollBoost(durationMs = 8000): void {
  try {
    _boostUntilMs = Date.now() + Math.max(0, durationMs)
  } catch {
    _boostUntilMs = 0
  }
  if (cursorPollTimer !== null && !_pollFast) {
    _pollFast = true
    _lastProximityExitMs = 0
    _restartPollTimer(POLL_FAST_MS)
  }
}
/** Last sent cursor position — used to suppress duplicate IPC messages. */
let _lastSentX = -9999
let _lastSentY = -9999
/** Seam-policy tracker threaded between ticks (see stickProbe.ts pillars). */
let _seamState: SeamTickState = {}

/* ── Diagnostic trace (EAVE_DIAG only) ─────────────────────────────
 * The poll is the single gate every hover has to pass, so when the shelf
 * "ignores" a hover the interesting question is always which gate said no.
 * Repeated identical skips are collapsed to one line per 500ms so a 60Hz
 * poll cannot drown the trace.
 */
let _diagSkipKey = ''
let _diagSkipAt = 0
let _diagLastEventAt = 0
let _diagMoveAt = 0

function diagSkip(reason: string): void {
  const now = Date.now()
  if (reason === _diagSkipKey && now - _diagSkipAt < 500) return
  _diagSkipKey = reason
  _diagSkipAt = now
  diag('poll', `skip ${reason}`)
}

/**
 * Bounded command line for either renderer load target.
 *
 * `?diag=1` switches the renderer's own trace on (see src/lib/diag.ts). It is
 * appended to the loaded URL rather than read from the environment because the
 * renderer is sandboxed and has no access to process.env.
 */
function rendererDiagQuery(): string {
  return process.env.EAVE_DIAG ? '?diag=1' : ''
}

/**
 * Run `fn` and record how long it held the main thread (diagnostic runs only).
 *
 * The main process is single-threaded: anything that blocks it for more than a
 * few dozen ms delays the cursor poll itself, and a delayed poll looks exactly
 * like "the shelf ignored my hover" from the user's side. Logging the slow
 * phases is how that code path gets identified instead of guessed at.
 */
function timeMain<T>(label: string, fn: () => T, thresholdMs = 15): T {
  if (!diagEnabled) return fn()
  const t0 = Date.now()
  const result = fn()
  const dt = Date.now() - t0
  if (dt >= thresholdMs) diag('slow', `${label} ${dt}ms`)
  return result
}

/** Wall-clock gap between consecutive poll ticks; a big gap means a stall. */
let _lastTickAt = 0

/**
 * Temporarily suspend the always-on-top heartbeat.
 *
 * The heartbeat calls setAlwaysOnTop() every 2 000 ms, which reasserts z-order
 * via SetWindowPos(HWND_TOPMOST) on Windows.  During a native drag the OS
 * renders the drag-ghost image using the DWM compositor at a layer that sits
 * BELOW HWND_TOPMOST windows.  Every heartbeat tick therefore pushes our
 * window in front of the ghost, making it disappear during any drag.
 *
 * Pausing the heartbeat for the duration of the drag keeps the window at its
 * current z-position and lets the DWM ghost stay visible for the full drag.
 * The heartbeat is re-enabled (and immediately re-asserts always-on-top) when
 * the drag ends.
 */
export function setHeartbeatPaused(paused: boolean): void {
  heartbeatPaused = paused
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
    if (paused) {
      // Temporarily lower window z-band from 'screen-saver' to 'normal' during active drag
      // so the Windows DWM drag-ghost image renders ON TOP of our window.
      mainWindow.setAlwaysOnTop(true, 'normal')
    } else {
      // Re-assert z-order immediately when drag ends so the window snaps back
      // to the correct level without waiting for the next heartbeat tick.
      mainWindow.setAlwaysOnTop(true, 'screen-saver')
    }
  }
}

/** Restart the poll timer at the given interval. Clears any existing timer. */
function _restartPollTimer(intervalMs: number): void {
  if (cursorPollTimer !== null) {
    clearInterval(cursorPollTimer)
  }
  cursorPollTimer = setInterval(_pollTick, intervalMs)
}

let lastHiddenFullscreenProbeAt = 0

/** Single cursor poll tick — shared by both fast and slow modes. */
function _pollTick(): void {
  if (runtime.quitting || hiddenByUser || !mainWindow || mainWindow.isDestroyed()) {
    diagSkip(hiddenByUser ? 'user-hidden' : 'quit')
    return
  }

  // Self-heal immediately when the user Alt+Tabs / Win+D's back to the desktop
  // while a game is still running in the background, without waiting up to
  // 800–2000ms for the background fullscreen monitor / heartbeat timers.
  if (hiddenByFullscreen) {
    const now = Date.now()
    if (now - lastHiddenFullscreenProbeAt >= 200) {
      lastHiddenFullscreenProbeAt = now
      const curSettings = loadSettings()
      if (!curSettings.suppressInFullscreen || !recheckFullscreenNow()) {
        exitFullscreenSuppression()
      }
    }
    if (hiddenByFullscreen) {
      diagSkip('fullscreen-hidden')
      return
    }
  }

  if (!mainWindow.isVisible() && !hiddenByIdle) {
    diagSkip('window-not-visible')
    return
  }

  // Stall detector: if the previous tick is more than 300ms old the loop was
  // blocked (a slow tick, a synchronous native call, a GC pause) — that is the
  // difference between "no hover" and "the hover was served 2s too late".
  const tickStartedAt = Date.now()
  if (diagEnabled) {
    if (_lastTickAt > 0 && tickStartedAt - _lastTickAt > 300) {
      diag('stall', `poll gap ${tickStartedAt - _lastTickAt}ms`)
    }
    _lastTickAt = tickStartedAt
  }

  const settings = diagEnabled ? timeMain('loadSettings', () => loadSettings()) : loadSettings()
  if (settings.suppressInFullscreen && isFullscreenAppActive()) {
    // The whole edge detector stops here while a fullscreen app owns the
    // screen — including the IPC that would open the panel. A stale `true`
    // would therefore look exactly like "the shelf ignores my hover", so
    // re-verify before going deaf: a wrong flag may cost one tick, never the
    // rest of the session.
    if (recheckFullscreenNow()) {
      if (diagEnabled) {
        const d = fullscreenDiagnostics()
        diagSkip(`fullscreen state=${d.state} fg=${d.fg || '?'} proc=${d.proc || '?'} fullscreenWindow=${d.fullscreenWindow ? 1 : 0}`)
      }
      return
    }
    if (diagEnabled) diag('main', 'fullscreen flag was stale — detector resumed')
  }

  const pt = screen.getCursorScreenPoint()

  // Versioned read: rebuilds automatically whenever the stick display id
  // changed (Settings/tray switch, re-resolution after topology events).
  const wa = diagEnabled
    ? timeMain('workAreaCache.get', () => workAreaCache.get(currentStickDisplayId))
    : workAreaCache.get(currentStickDisplayId)
  if (!wa) {
    if (diagEnabled) diagSkip('no-work-area')
    return // no successful enumeration yet; retry next tick
  }

  // Seam-aware probe (unit-tested against simulated multi-display
  // topologies in tests/stickProbeScenarios.test.ts). The returned
  // armedInEdge is what the renderer's dwell consumes: own pixels only,
  // slow enough to be intent, and outside any post-crossing lockout.
  const seam = probeSeamAware(
    {
      cursor: pt,
      workArea: wa,
      stickPosition: settings.stickPosition,
      hotZoneWidth: currentHotZoneWidth,
      now: tickStartedAt
    },
    _seamState
  )
  _seamState = seam.nextState
  if (seam.probe.garbage) {
    if (diagEnabled) diagSkip('garbage-cursor')
    return
  }

  const clientX = seam.probe.clientX
  const clientY = seam.probe.clientY
  const distFromEdge = seam.probe.distFromEdge

  // ── Adaptive speed: switch to fast poll when cursor approaches the edge ──
  // The launch/wake boost forces FAST during the cold window so the first
  // hover never waits on a SLOW tick. `isNearProximity` behavior is untouched.
  const nearProximity = isNearProximity(distFromEdge) || tickStartedAt < _boostUntilMs

  if (nearProximity || interactive) {
    _lastProximityExitMs = 0  // reset cooldown
    if (!_pollFast) {
      _pollFast = true
      _restartPollTimer(POLL_FAST_MS)
    }
  } else {
    // Cursor is far from edge and panel is closed.
    if (_pollFast) {
      if (_lastProximityExitMs === 0) {
        _lastProximityExitMs = tickStartedAt
      }
      // Wait for the cooldown before throttling back.
      if (tickStartedAt - _lastProximityExitMs >= SLOW_COOLDOWN_MS) {
        _pollFast = false
        _lastProximityExitMs = 0
        const slowMs = powerMonitor.isOnBatteryPower() ? POLL_SLOW_BATTERY_MS : POLL_SLOW_AC_MS
        _restartPollTimer(slowMs)
        return
      }
    }
  }

  // Seam-aware verdict replaces the raw band test: fast traversal through a
  // display boundary never arms the opener, while outer-edge behavior is
  // preserved (cursor clamps at hardware edges => speed ~0, no crossings).
  let inEdge = seam.armedInEdge

  // Zero-lag fullscreen & game-input guard right before arming the edge:
  // 1) Re-check fullscreen synchronously (<1µs) even when the 800ms cache still
  //    reads false — closes the 0–800ms race right after launching/Alt-Tabbing
  //    into a game.
  // 2) Suppress hover opening while right/middle mouse buttons are physically
  //    held down (e.g. rotating a 3D camera or middle-click scrolling in games);
  //    left button stays allowed so OS file drag-to-edge keeps working.
  if (inEdge && !interactive) {
    if (settings.suppressInFullscreen && recheckFullscreenNow()) {
      enterFullscreenSuppression()
      if (diagEnabled) diagSkip('fullscreen-live-block')
      return
    }
    if (isNonDragMouseButtonDown() || isCursorHidden()) {
      inEdge = false
    } else if (hiddenByIdle && (settings.hoverActivation ?? true)) {
      // Surface the idle-hidden window right as the cursor arms the edge so it
      // is already ready before the 40ms dwell fires; auto-rehide if the cursor
      // leaves before opening.
      exitIdleHide(Math.max(900, (settings.hoverOpenDelay ?? 0) + 500))
    }
  }

  const newState = inEdge

  // ── Fix 5: IPC gating — suppress redundant messages ──────────────────────
  const IPC_MIN_DELTA_PX = 3
  const nearEdge = isNearProximity(distFromEdge)

  const positionChangedEnough =
    Math.abs(clientX - _lastSentX) >= IPC_MIN_DELTA_PX ||
    Math.abs(clientY - _lastSentY) >= IPC_MIN_DELTA_PX

  const shouldSend =
    newState !== lastEdgeState || interactive || inEdge || (nearEdge && positionChangedEnough)

  if (shouldSend) {
    const armed = newState !== lastEdgeState
    // Deferred, never inline: captureBackdrop is a synchronous GDI grab plus a
    // PNG encode (tens of ms) and this tick is what decides whether the panel
    // opens. Running it here delayed the very event it exists to prepare for.
    if (newState && !lastEdgeState && !interactive) {
      scheduleBackdropRefresh(0)
    }
    if (diagEnabled) {
      const now = Date.now()
      if (armed) {
        diag(
          'poll',
          `arm->${newState ? 'IN' : 'out'} dist=${distFromEdge.toFixed(1)} x=${clientX.toFixed(0)} y=${clientY.toFixed(0)} fast=${_pollFast ? 1 : 0}`
        )
      } else if (!interactive && now - _diagMoveAt >= 250) {
        _diagMoveAt = now
        diag('poll', `move dist=${distFromEdge.toFixed(1)} x=${clientX.toFixed(0)} y=${clientY.toFixed(0)}`)
      }
      _diagLastEventAt = now
      _diagSkipKey = ''
    }
    lastEdgeState = newState
    _lastSentX = clientX
    _lastSentY = clientY
    sendToMainWindow('window:cursor-edge', {
      x: clientX,
      y: clientY,
      inEdge,
      inZone: true,
      stickPosition: settings.stickPosition,
      displayWidth: wa.width,
      displayHeight: wa.height
    })
  } else if (diagEnabled && tickStartedAt - _diagLastEventAt > 2000) {
    _diagLastEventAt = tickStartedAt
    diag(
      'poll',
      `idle dist=${distFromEdge.toFixed(1)} armed=${inEdge ? 1 : 0} slow=${seam.slowEnough ? 1 : 0} ` +
        `locked=${seam.lockedOut ? 1 : 0} speed=${seam.speedPxPerMs === null ? '?' : seam.speedPxPerMs.toFixed(2)} ` +
        `fast=${_pollFast ? 1 : 0} interactive=${interactive ? 1 : 0}`
    )
    _diagSkipKey = ''
  }

  // Total time this tick held the main thread (capture + IPC + settings read).
  if (diagEnabled) {
    const tickMs = Date.now() - tickStartedAt
    if (tickMs >= 30) diag('slow', `tick ${tickMs}ms (armed=${inEdge ? 1 : 0} interactive=${interactive ? 1 : 0})`)
  }
}

export function startCursorPoll(): void {
  if (cursorPollTimer !== null) return
  // Start in slow mode; will accelerate when cursor approaches the edge.
  const slowMs = powerMonitor.isOnBatteryPower() ? POLL_SLOW_BATTERY_MS : POLL_SLOW_AC_MS
  _pollFast = false
  cursorPollTimer = setInterval(_pollTick, slowMs)
  // Cold-start boost: hold FAST briefly so the very first hover after a
  // device restart / full relaunch responds on a 16ms tick, not a 75/100ms
  // one. Self-expiring; idle battery behavior after the window is unchanged.
  requestPollBoost(8000)
}

export function stopCursorPoll(): void {
  cancelIdleCacheRelease()
  cancelMemoryTrim()
  cancelIdleHideTimer()
  cancelFullscreenHideTimer()
  if (cursorPollTimer !== null) {
    clearInterval(cursorPollTimer)
    cursorPollTimer = null
  }
}

function getStickGeometry(): { x: number; y: number; width: number; height: number } {
  let settings = loadSettings()
  const primaryDisplay = screen.getPrimaryDisplay()
  const allDisplays = screen.getAllDisplays().map(d => ({
    id: d.id,
    workArea: { ...d.workArea },
    scaleFactor: d.scaleFactor,
    isPrimary: d.id === primaryDisplay.id
  }))

  const bladeWidth = resolvePanelWidth(settings)
  const currentWindowWidth = resolveStickWindowWidth(bladeWidth, previewActive)

  const result = computeStickBounds({
    position: settings.stickPosition,
    displays: allDisplays,
    displayId: settings.stickDisplayId,
    savedWorkArea: settings.stickDisplayWorkArea,
    savedScaleFactor: settings.stickDisplayScaleFactor,
    windowWidth: currentWindowWidth,
    topPanelWidth: settings.topPanelWidth,
    topPanelHeight: resolveTopPanelHeight(settings),
    horizontalOffset: settings.horizontalOffset,
    currentBounds: getMainWindow()?.getBounds(),
    previewActive
  })

  const resolved = result.resolvedDisplay

  // ── Self-heal: persist fresh geometry whenever the resolved display differs ──
  // This covers two scenarios:
  //   A) Cross-reboot: OS re-assigned a new numeric ID to the same physical monitor.
  //      We matched via Tier-2 fuzzy bounds — now save the new ID so future same-
  //      session lookups hit Tier-1 instantly.
  //   B) Display disconnected: Tier-4 fell back to primary — clear stale persisted
  //      display so the app stays fully usable and the UI shows primary as active.
  const idChanged = settings.stickDisplayId !== undefined && settings.stickDisplayId !== resolved.id
  const idWasStale = settings.stickDisplayId !== undefined && !allDisplays.some(d => d.id === settings.stickDisplayId)

  if (idWasStale) {
    // Fix 3: Consecutive-stale-reads guard.
    //
    // When a TV mirror is active, Windows briefly removes and re-adds display IDs
    // during EDID renegotiation. This makes idWasStale=true for a single call even
    // though the user's chosen monitor is still physically connected.
    //
    // Before this fix: the very first stale read immediately wrote stickDisplayId=undefined
    // to disk, permanently wiping the user's monitor choice.
    //
    // After this fix: we require the ID to be absent in 2 CONSECUTIVE calls before
    // treating it as genuinely gone. With the 600ms debounce on display events, two
    // consecutive stale reads means the display has been absent for >600ms — a real
    // disconnection, not a transient OS reconfiguration.
    staleIdConsecutiveCount++
    const STALE_THRESHOLD = 2
    if (staleIdConsecutiveCount < STALE_THRESHOLD) {
      console.log(`[Main] Display ${settings.stickDisplayId} temporarily absent (count=${staleIdConsecutiveCount}/${STALE_THRESHOLD}) — holding preference, will re-evaluate.`)
      // Don't wipe settings yet — just reposition using what was resolved (likely Tier-2 or Tier-4)
    } else {
      staleIdConsecutiveCount = 0
      // The old ID no longer exists in this session (disconnected or reboot rename).
      // Check whether we recovered via Tier-2 or fell all the way to primary.
      const recoveredViaBounds = settings.stickDisplayWorkArea !== undefined && resolved.id !== primaryDisplay.id
      if (recoveredViaBounds) {
        console.log(`[Main] Display ${settings.stickDisplayId} re-matched via geometry to display ${resolved.id} — updating persisted ID.`)
      } else {
        console.log(`[Main] Display ${settings.stickDisplayId} disconnected or unrecognised after ${STALE_THRESHOLD} checks. Falling back to display ${resolved.id}.`)
      }
      settings = saveSettings({
        stickDisplayId: recoveredViaBounds ? resolved.id : undefined,
        stickDisplayWorkArea: recoveredViaBounds ? resolved.workArea : undefined,
        stickDisplayScaleFactor: recoveredViaBounds ? resolved.scaleFactor : undefined
      })
      sendToMainWindow('state:settings', settings)
      if (!recoveredViaBounds) {
        // Genuinely fell back — briefly show panel on new location.
        popUpAndRetract(1500)
      }
    }
  } else {
    // Reset counter: the saved ID was found this call — monitor is present.
    staleIdConsecutiveCount = 0

    if (idChanged) {
      // Shouldn't happen if Tier-1 matched, but guard it anyway.
      settings = saveSettings({
        stickDisplayId: resolved.id,
        stickDisplayWorkArea: resolved.workArea,
        stickDisplayScaleFactor: resolved.scaleFactor
      })
      sendToMainWindow('state:settings', settings)
    } else if (settings.stickDisplayId !== undefined && (
      settings.stickDisplayWorkArea === undefined ||
      settings.stickDisplayScaleFactor === undefined
    )) {
      // Upgrade: user had a stickDisplayId saved before this feature was added;
      // backfill geometry silently so the next reboot can fuzzy-match.
      saveSettings({
        stickDisplayWorkArea: resolved.workArea,
        stickDisplayScaleFactor: resolved.scaleFactor
      })
    }
  }

  currentStickDisplayId = resolved.id
  // CRITICAL: re-version the poll cache to the freshly resolved display.
  // Without this, Settings/tray display switches moved the WINDOW correctly
  // while edge detection kept measuring against the previous monitor's
  // origin (the "hover secondary does nothing, hover primary opens it on
  // secondary" report).
  workAreaCache.refresh(resolved.id)
  return { x: result.x, y: result.y, width: result.width, height: result.height }
}

export function createWindow(): BrowserWindow {
  wdaAppliedAtMs = 0
  const { x, y, width, height } = getStickGeometry()

  mainWindow = new BrowserWindow({
    icon: PATHS.icon(),
    x,
    y,
    width,
    height,
    show: false,
    frame: false,
    fullscreenable: false,
    maximizable: false,
    minWidth: 1,
    minHeight: 1,
    movable: false,
    resizable: false,
    transparent: true,
    hasShadow: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    // Keep Win32 `focusable: true` and enforce non-activating clicks strictly
    // via WS_EX_NOACTIVATE + showInactive(). Setting Electron's `focusable: false`
    // on Windows makes Chromium's HWNDMessageHandler::OnMouseActivate return
    // MA_NOACTIVATEANDEAT (4) instead of MA_NOACTIVATE (3), which causes Windows
    // to silently eat/discard WM_LBUTTONDOWN after Alt+Tab or hide()/showInactive()
    // while WM_MOUSEMOVE (hover/tooltips) still works.
    focusable: process.platform === 'win32',
    backgroundColor: '#00000000',
    roundedCorners: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      // This window is a 3px sliver at the screen edge and is regularly covered
      // by other always-on-top / fullscreen windows. Chromium throttles timers
      // and stops requestAnimationFrame for windows it thinks are hidden — and
      // the whole open gesture is one 40ms timer plus one rAF commit, so a
      // throttled renderer silently ignores hovers the main process reports.
      backgroundThrottling: false
    }
  })

  // Start click-through with no forwarding — edge detection is done via cursor poll.
  mainWindow.setIgnoreMouseEvents(true, { forward: false })

  // Apply WS_EX_NOACTIVATE + WS_EX_TOOLWINDOW so clicking never steals focus
  // and screenshot / Alt+Tab pickers treat the overlay as an auxiliary tool window.
  applyNoActivateStyle(mainWindow, true)
  applyToolWindowStyle(mainWindow)

  if (process.platform === 'win32' && addClipboardFormatListenerFn) {
    try {
      const hwnd = getHwnd(mainWindow)
      if (hwnd) {
        addClipboardFormatListenerFn(hwnd)
        mainWindow.hookWindowMessage(WM_CLIPBOARDUPDATE, () => {
          for (const listener of onClipboardUpdateListeners) {
            try { listener() } catch (err) {
              console.error('[Main] Error in clipboard-update listener:', err)
            }
          }
        })
        mainWindow.on('closed', () => {
          try { removeClipboardFormatListenerFn?.(hwnd) } catch { /* ignore */ }
        })
      }
    } catch (err) {
      console.error('[Main] Failed to register clipboard format listener:', err)
    }
  }

  // Listen for Windows Explorer restart/crash to purge ghost taskbar icons and restore tray.
  if (process.platform === 'win32' && registerWindowMessageFn) {
    try {
      const taskbarCreatedMsg = registerWindowMessageFn('TaskbarCreated')
      if (taskbarCreatedMsg > 0) {
        mainWindow.hookWindowMessage(taskbarCreatedMsg, () => {
          console.log('[Main] TaskbarCreated message received from Windows Explorer — refreshing taskbar state & tray')
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.setSkipTaskbar(true)
            if (
              mainWindow.isVisible() &&
              !hiddenByIdle &&
              !hiddenByFullscreen &&
              !hiddenByUser &&
              !recheckFullscreenNow()
            ) {
              mainWindow.setAlwaysOnTop(true, 'screen-saver')
            }
          }
          for (const listener of onTaskbarCreatedListeners) {
            try { listener() } catch (err) { console.error('[Main] Error in onTaskbarCreated listener:', err) }
          }
        })
      }
    } catch (err) {
      console.error('[Main] Failed to hook TaskbarCreated window message:', err)
    }
  }

  registerFullscreenActiveListener(() => {
    const settings = loadSettings()
    if (settings.suppressInFullscreen) {
      enterFullscreenSuppression()
    }
  })

  registerFullscreenChangeListener((active) => {
    const settings = loadSettings()
    if (active) {
      if (settings.suppressInFullscreen) {
        enterFullscreenSuppression()
      }
    } else {
      exitFullscreenSuppression()
    }
  })

  const handleDisplayChange = (triggerPopUp = false) => {
    updateCachedWorkArea()
    // Fullscreen games frequently trigger `display-metrics-changed` when switching
    // resolution / HDR / refresh rate. Calling showInactive() + setAlwaysOnTop()
    // here kicks exclusive D3D games back to the desktop in a loop — defer the
    // reposition until the game exits fullscreen.
    if (hiddenByFullscreen || recheckFullscreenNow()) {
      pendingRepositionAfterFullscreen = true
      diag('main', 'deferred repositionWindow during fullscreen display-metrics-changed')
      return
    }
    console.log('[Main] Display metrics/topology changed — validating bounds and repositioning window')
    repositionWindow()
    if (triggerPopUp) {
      popUpAndRetract(1500)
    }
  }

  // Fix 2: Debounce display-metrics-changed.
  //
  // When a TV is in mirror mode, Windows can fire this event 5–20 times in rapid
  // succession each time the TV turns on/off, wakes, or renegotiates EDID.
  // Without debouncing, each of those 20 calls hits repositionWindow() while the
  // display list is in a transitional state, potentially resolving to the wrong
  // display at intermediate frames.
  //
  // 600ms is enough for Windows DWM to finish all its display-topology bookkeeping
  // after a single physical event, while being fast enough to feel instantaneous.
  let displayChangeDebounceTimer: ReturnType<typeof setTimeout> | null = null
  const handleDisplayChangeDebounced = (triggerPopUp = false) => {
    if (displayChangeDebounceTimer !== null) {
      clearTimeout(displayChangeDebounceTimer)
    }
    displayChangeDebounceTimer = setTimeout(() => {
      displayChangeDebounceTimer = null
      handleDisplayChange(triggerPopUp)
    }, 600)
  }

  // Keep the panel glued to the primary display if the work area changes.
  screen.on('display-metrics-changed', () => handleDisplayChangeDebounced(false))
  screen.on('display-added', () => {
    handleDisplayChangeDebounced(true)
  })
  screen.on('display-removed', () => {
    handleDisplayChangeDebounced(true)
  })

  // Respect OS-level always-on-top reordering, while rejecting unexpected OS
  // activation whenever Eave did NOT explicitly request keyboard focus
  // (e.g. prevents stealing GetForegroundWindow() from fullscreen games or
  // game automation tools such as BetterGI).
  mainWindow.on('focus', () => {
    if (runtime.quitting || !mainWindow || mainWindow.isDestroyed()) return
    if (!focusabilityApplied) {
      applyNoActivateStyle(mainWindow, true)
      applyToolWindowStyle(mainWindow)
      if (holdsOwnForeground() && isRestorableForegroundTarget(lastExternalForeground)) {
        void restoreFgAwaited(lastExternalForeground, 'unexpected-focus-return', {
          abortIfOtherExternalActive: true
        }).catch(() => {})
      }
      return
    }
    if (hiddenByFullscreen || (!manualOverrideInFullscreen && loadSettings().suppressInFullscreen && recheckFullscreenNow())) {
      return
    }
    mainWindow?.setAlwaysOnTop(true, 'screen-saver')
    reassertGlassSoon()
  })

  // Losing activation is the moment the panel can slip under the glass.
  mainWindow.on('blur', () => {
    reassertGlassSoon()
  })

  // Open external links in the default browser (http/https allowlist only).
  mainWindow.webContents.setWindowOpenHandler((details) => {
    try {
      const parsed = new URL(details.url)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        void shell.openExternal(parsed.href)
      }
    } catch { /* ignore malformed URL */ }
    return { action: 'deny' }
  })

  // Load the renderer. `?diag=1` (EAVE_DIAG builds only) switches the
  // renderer's own diagnostic trace on — see src/lib/diag.ts.
  if (APP_CONFIG.is.dev && process.env.ELECTRON_RENDERER_URL) {
    mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL + rendererDiagQuery())
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'), {
      search: rendererDiagQuery().replace(/^\?/, '')
    })
  }

  mainWindow.once('ready-to-show', () => {
    if (!mainWindow) return
    const curSettings = loadSettings()
    if (curSettings.suppressInFullscreen && recheckFullscreenNow()) {
      hiddenByFullscreen = true
      applyNoActivateStyle(mainWindow, true)
      applyToolWindowStyle(mainWindow)
      scheduleIdleCacheRelease()
      scheduleMemoryTrim()
      diag('main', 'deferred initial showInactive while fullscreen app is active')
      return
    }
    showOverlayWindowInactive(mainWindow)
    // Hide the transparent overlay once the 2.2s startup edge beacon fades out
    // so no invisible window rectangle remains over the desktop while idle.
    scheduleIdleHide(2500)
    // Also trim when the app is launched and left sitting on the edge without
    // ever being opened. A later hover cancels this via setInteractive(true).
    scheduleIdleCacheRelease()
    scheduleMemoryTrim()
  })

  mainWindow.webContents.on('console-message', (_event, _level, message, line, sourceId) => {
    console.log(`[Renderer] ${message} (${sourceId}:${line})`)
    diag('renderer', message)
  })

  mainWindow.on('close', (e) => {
    if (!runtime.quitting) {
      e.preventDefault()
    }
  })

  mainWindow.on('closed', () => {
    stopLiveLiquidStream()
  })

  // Periodic heartbeat: Windows fullscreen apps (Chrome YouTube, games) push
  // floating windows behind them. Re-asserting 'screen-saver' level periodically
  // ensures the panel re-appears when the user exits fullscreen.
  //
  // Power fix: interval increased from 500ms to 2000ms.
  // The old 500ms interval called SetWindowPos(HWND_TOPMOST) 120 times/min,
  // even when nothing was happening. 2000ms reduces this to 30 times/min with
  // no perceptible difference — the panel reappears within 2s of a fullscreen
  // app losing focus, which is already faster than the user notices.
  if (heartbeatTimer !== null) clearInterval(heartbeatTimer)
  heartbeatTimer = setInterval(() => {
    if (runtime.quitting || heartbeatPaused) return
    if (!mainWindow || mainWindow.isDestroyed()) return
    // Fast idle exit: when the overlay is hidden while idle/by user (the 99%
    // steady state) and not waiting on fullscreen exit, do zero Win32 work here
    // (the dedicated 800ms fullscreen monitor already tracks transitions).
    if (!hiddenByFullscreen && (hiddenByIdle || hiddenByUser || !mainWindow.isVisible())) {
      return
    }
    const curSettings = loadSettings()
    const inFullscreenNow = recheckFullscreenNow()
    if (hiddenByFullscreen) {
      if (!curSettings.suppressInFullscreen || !inFullscreenNow) {
        exitFullscreenSuppression()
      }
      return
    }
    if (interactive) {
      // Self-heal the one drift that bricks the app: our flag says the panel is
      // interactive but the HWND still has WS_EX_TRANSPARENT, so every click
      // walks through it to whatever is behind. Hover still opens the shelf,
      // which makes it look alive while nothing on it responds.
      if (isClickThrough(mainWindow)) {
        diag('main', 'click-through drifted while open — re-arming clicks')
        applyMouseState(true)
      }
      return
    }
    if (inFullscreenNow) {
      if (curSettings.suppressInFullscreen) {
        enterFullscreenSuppression()
      }
      // Never push `screen-saver` z-order over an active fullscreen game from
      // the idle heartbeat, even if hover suppression is turned off.
      return
    }
    mainWindow.setAlwaysOnTop(true, 'screen-saver')
  }, 2000)

  return mainWindow
}

export function stopHeartbeat(): void {
  stopLiveLiquidStream()
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer)
    heartbeatTimer = null
  }
}

let onWindowRepositioned: (() => void) | null = null
export function registerWindowRepositionListener(fn: () => void): void {
  onWindowRepositioned = fn
}

export function getActiveDisplayId(allDisplays?: Electron.Display[]): number {
  const displays = allDisplays ?? screen.getAllDisplays()
  const settings = loadSettings()
  const primary = screen.getPrimaryDisplay()

  // Tier 1: exact session-local ID match.
  if (settings.stickDisplayId !== undefined && displays.some(d => d.id === settings.stickDisplayId)) {
    return settings.stickDisplayId
  }

  // Tier 2: fuzzy workArea match (cross-reboot).
  if (settings.stickDisplayWorkArea !== undefined) {
    const TOLERANCE = 8
    const sa = settings.stickDisplayWorkArea
    const candidates = displays.filter(d =>
      Math.abs(d.workArea.x - sa.x) <= TOLERANCE &&
      Math.abs(d.workArea.y - sa.y) <= TOLERANCE &&
      Math.abs(d.workArea.width - sa.width) <= TOLERANCE &&
      Math.abs(d.workArea.height - sa.height) <= TOLERANCE
    )
    if (candidates.length === 1) return candidates[0].id
    if (candidates.length > 1 && settings.stickDisplayScaleFactor !== undefined) {
      const byScale = candidates.find(d => d.scaleFactor === settings.stickDisplayScaleFactor)
      if (byScale) return byScale.id
      return candidates[0].id
    }
    if (candidates.length > 1) return candidates[0].id
  }

  // Tier 3: in-memory ID set this session by getStickGeometry.
  if (currentStickDisplayId !== undefined && displays.some(d => d.id === currentStickDisplayId)) {
    return currentStickDisplayId
  }

  // Tier 4: primary fallback.
  return primary.id
}

export function getDisplayListOptions(): Array<{
  id: number
  bounds: { x: number; y: number; width: number; height: number }
  workArea: { x: number; y: number; width: number; height: number }
  scaleFactor: number
  isPrimary: boolean
  isCurrent: boolean
  label: string
  name: string
  resolution: string
}> {
  const all = screen.getAllDisplays()
  const primary = screen.getPrimaryDisplay()
  const activeId = getActiveDisplayId(all)

  const settings = loadSettings()
  const langCode = resolveMainLanguageCode(settings.language, app.getPreferredSystemLanguages())
  const dict = MAIN_STRINGS[langCode]
  const primaryText = dict?.primaryDisplay || MAIN_STRINGS.en.primaryDisplay
  // Localized side tags reuse the fully translated tray words; vertical
  // arrangements get no tag rather than inventing untranslated strings.
  const sideWord = (key: 'left' | 'right'): string =>
    (dict?.tray?.[key]) || MAIN_STRINGS.en.tray[key] || key

  return all.map((d, index) => {
    const isPrimary = d.id === primary.id
    const rawName = (d as any).label || (d as any).name || ''
    const fallbackName = isPrimary ? primaryText : `Display ${index + 1}`
    const baseName = rawName.trim() ? rawName.trim() : fallbackName
    const name = isPrimary
      ? (baseName.toLowerCase().includes('primary') || baseName === primaryText ? baseName : `${baseName} (${primaryText})`)
      : baseName
    const scale = d.scaleFactor || 1
    const physW = Math.round(d.bounds.width * scale)
    const physH = Math.round(d.bounds.height * scale)
    const resolution = `${physW}×${physH}`

    // Positional tag so users can tell which entry is which physical panel:
    // non-primary displays on the same row as the primary are tagged with the
    // localized side they sit on ("Display 2 · Right · 2560×1440").
    let positionTag = ''
    if (!isPrimary) {
      const sameRow =
        Math.abs(d.bounds.y - primary.bounds.y) <= Math.max(primary.bounds.height, d.bounds.height) / 2
      if (sameRow) {
        positionTag = ` · ${sideWord(d.bounds.x > primary.bounds.x ? 'right' : 'left')}`
      }
    }

    return {
      id: d.id,
      bounds: { x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height },
      workArea: { x: d.workArea.x, y: d.workArea.y, width: d.workArea.width, height: d.workArea.height },
      scaleFactor: scale,
      isPrimary,
      isCurrent: d.id === activeId,
      label: `${name}${positionTag} ${resolution}`,
      name,
      resolution
    }
  })
}

let popUpTimer: ReturnType<typeof setTimeout> | null = null
export function popUpAndRetract(durationMs = 1500): void {
  if (runtime.quitting || !mainWindow || mainWindow.isDestroyed() || !mainWindow.webContents || mainWindow.webContents.isDestroyed()) return
  if (hiddenByFullscreen || (!manualOverrideInFullscreen && loadSettings().suppressInFullscreen && recheckFullscreenNow())) {
    diag('main', 'suppressed popUpAndRetract during fullscreen')
    return
  }
  cancelIdleHideTimer()
  hiddenByIdle = false
  hiddenByUser = false
  if (mainWindow.isMinimized()) mainWindow.restore()
  showOverlayWindowInactive(mainWindow)

  const wasAlreadyOpen = interactive
  console.log(`[Main] Popping up panel briefly to confirm new screen/edge location (wasAlreadyOpen=${wasAlreadyOpen})`)
  sendToMainWindow('window:toggle', true, { focus: false })

  if (popUpTimer !== null) clearTimeout(popUpTimer)
  if (!wasAlreadyOpen) {
    popUpTimer = setTimeout(() => {
      popUpTimer = null
      if (mainWindow && !mainWindow.isDestroyed()) {
        console.log('[Main] Retracting panel after brief confirmation pop-up')
        sendToMainWindow('window:toggle', false)
        scheduleIdleHide(400)
      }
    }, durationMs)
  }
}

export function repositionWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  if (loadSettings().suppressInFullscreen && !manualOverrideInFullscreen && (hiddenByFullscreen || recheckFullscreenNow())) {
    pendingRepositionAfterFullscreen = true
    diag('main', 'deferred repositionWindow during fullscreen')
    return
  }
  const g = getStickGeometry()
  applyWindowBounds(g)
  if (!hiddenByIdle && !hiddenByFullscreen && !hiddenByUser) {
    if (mainWindow.isMinimized()) mainWindow.restore()
    showOverlayWindowInactive(mainWindow)
  }
  refreshAcrylicPosition()
  if (interactive && wantsLiveLiquidGlass()) {
    // `showInactive()` above resets Win32 display affinity to 0, so always
    // re-arm WDA_EXCLUDEFROMCAPTURE cleanly via `startLiveLiquidStream`.
    startLiveLiquidStream(WDA_SETTLE_MS, true)
  } else if (interactive && loadSettings().glassStyle === 'liquid') {
    pushLiquidBackdrop()
  }
  onWindowRepositioned?.()
}

/** Toggle the panel between shown (always on top) and fully hidden. */
export function setVisible(visible: boolean): void {
  if (!mainWindow) return
  cancelFullscreenHideTimer()
  cancelIdleHideTimer()
  if (visible) {
    hiddenByFullscreen = false
    hiddenByIdle = false
    hiddenByUser = false
    if (recheckFullscreenNow()) {
      manualOverrideInFullscreen = true
    }
    showOverlayWindowInactive(mainWindow)
    // Prime the frost snapshot so the very first hover already has one.
    scheduleBackdropRefresh(1200)
  } else {
    hiddenByFullscreen = false
    hiddenByIdle = false
    hiddenByUser = true
    manualOverrideInFullscreen = false
    hideAcrylicLayer()
    stopLiveLiquidStream()
    mainWindow.hide()
    scheduleIdleCacheRelease()
    scheduleMemoryTrim()
  }
}

/**
 * Re-assert the glass layer directly under the panel, now and once the
 * activation handoff has settled. When the panel is made focusable (hotkey
 * recorder, search) and then released, Windows can drop the panel below the
 * topmost glass overlay for a moment — the blur then covers the whole blade,
 * which reads as "the UI went blurry" until something forces a repaint.
 */
function reassertGlassSoon(): void {
  reassertAcrylicOrder()
  setTimeout(reassertAcrylicOrder, 120)
  setTimeout(reassertAcrylicOrder, 420)
}

export function setWindowFocusable(focusable: boolean): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      // Skip redundant native writes: even "no-op" style/focusability calls
      // have disturbed the foreground in traces, so never repeat them.
      if (focusabilityApplied === focusable) {
        if (focusable) {
          try { mainWindow.focus() } catch { /* ignore */ }
          return
        }
        if (!holdsOwnForeground()) {
          return
        }
      }
      if (!focusable) {
        // Trace-proven: these native writes can drop or move the foreground
        // (observed: target -> NONE), and any guard read AFTER the writes
        // then sees "not us" and skips recovery. So snapshot the foreground
        // BEFORE, write, then repair AFTER based on fresh readings:
        // - after==us or after==none: the writes broke it. Restore `before`
        //   when it was a healthy other window (exact truth just observed),
        //   else the captured app. Verified with retries; nothing native
        //   runs after the handoff.
        // - after==healthy other window: untouched, leave it alone (covers
        //   Alt+Tab-away: never yanks the user back).
        const self = getHwnd(mainWindow)
        const isSelf = (h: number | bigint): boolean => !!self && !!h && hwndNumber(h) === hwndNumber(self)
        const before = currentFg()
        const beforeHealthy = usableHwnd(before) && !isSelf(before)
        applyNoActivateStyle(mainWindow, true)
        traceFg('setWindowFocusable(false) after NOACTIVATE')
        // Never call setFocusable(false) on Windows: it flips Chromium's
        // CanActivate() to false, causing WM_MOUSEACTIVATE to return
        // MA_NOACTIVATEANDEAT (4) and eat subsequent mouse clicks.
        if (process.platform !== 'win32') {
          mainWindow.setFocusable(false)
          traceFg('setWindowFocusable(false) after setFocusable')
        }
        focusabilityApplied = false
        const after = currentFg()
        if (!hiddenByFullscreen && !recheckFullscreenNow() && (!usableHwnd(after) || isSelf(after))) {
          const target = beforeHealthy ? before : lastExternalForeground
          console.log(
            `[Focus] release repair: before=${before ? hwndHex(before) : 'none'} ` +
            `after=${after ? hwndHex(after) : 'none'} target=${usableHwnd(target) ? hwndHex(target) : 'none'}`
          )
          if (isRestorableForegroundTarget(target)) {
            void restoreFgAwaited(target, 'release-repair', {
              abortIfOtherExternalActive: true
            }).catch(() => {})
          }
        }
        reassertGlassSoon()
        return
      }
      applyNoActivateStyle(mainWindow, false)
      if (process.platform !== 'win32') {
        mainWindow.setFocusable(true)
      }
      focusabilityApplied = true
      mainWindow.focus()
      traceFg('setWindowFocusable(true) exit')
      reassertGlassSoon()
    } catch {}
  }
}

export function focusMainWindow(): void {
  setWindowFocusable(true)
}


