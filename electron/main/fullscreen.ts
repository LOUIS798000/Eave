/**
 * Fullscreen Game & Presentation Detection Module.
 *
 * Detects when a Direct3D exclusive fullscreen game, borderless fullscreen
 * game (DX12 / Vulkan / UE / Unity), fullscreen video, or presentation is
 * active in the foreground.
 *
 * Why SHQueryUserNotificationState alone is not enough (in BOTH directions):
 *   1. False positives: `QUNS_BUSY` (2) is also reported when the Windows
 *      desktop/shell has focus, so state 2 must verify that the foreground
 *      window is actually fullscreen.
 *   2. False negatives: modern borderless fullscreen games (DX12 flip-model,
 *      Vulkan, Unity/Unreal) and fullscreen browser video frequently report
 *      `QUNS_ACCEPTS_NOTIFICATIONS` (5) or `QUNS_APP` (7) rather than
 *      `QUNS_RUNNING_D3D_FULL_SCREEN` (3) or `QUNS_BUSY` (2). Waiting solely
 *      for state 2/3/4 lets mouse swipes in those games pop Eave open.
 *
 * Solution: combine `SHQueryUserNotificationState` (catches exclusive D3D and
 * presentation mode immediately) with a strict, physical-pixel Win32 monitor
 * geometry check (`MonitorFromWindow` + `GetMonitorInfoW` + `GetWindowRect` +
 * `GetClientRect` + `IsZoomed` + `GWL_STYLE`) that reliably catches borderless
 * fullscreen games while never misclassifying normal maximized desktop windows
 * (both with a visible taskbar and with an auto-hidden/absent taskbar).
 */
import koffi from 'koffi'
import { screen } from 'electron'
import { basename } from 'node:path'

// Windows QUERY_USER_NOTIFICATION_STATE enum values:
// 1 = QUNS_NOT_PRESENT        (screen saver / locked)
// 2 = QUNS_BUSY               (fullscreen app / presentation mode / desktop shell focus)
// 3 = QUNS_RUNNING_D3D_FULL_SCREEN (D3D fullscreen game — can linger after Alt+Tab/Win+D!)
// 4 = QUNS_PRESENTATION_MODE  (PowerPoint / Keynote presentation)
// 5 = QUNS_ACCEPTS_NOTIFICATIONS (normal desktop — also reported by many borderless games)
// 6 = QUNS_QUIET_TIME         (first-logon quiet time)
// 7 = QUNS_APP                (Windows Store / UWP app)
const QUNS_BUSY = 2
const QUNS_RUNNING_D3D_FULL_SCREEN = 3
const QUNS_PRESENTATION_MODE = 4
const QUNS_ACCEPTS_NOTIFICATIONS = 5
const QUNS_QUIET_TIME = 6
const QUNS_APP = 7

// Windows Desktop & Shell window classes that must never count as fullscreen apps.
const DESKTOP_SHELL_CLASSES = new Set([
  'Progman',
  'WorkerW',
  'Shell_TrayWnd',
  'Shell_SecondaryTrayWnd',
  'ImmersiveLauncher',
  'MultitaskingViewFrame',
  'XamlExplorerHostIslandWindow',
  'TaskListThumbnailWnd',
  'NotifyIconOverflowWindow',
  'DV2ControlHost',
  'Shell_InputSwitchTopLevelWindow',
  'ForegroundStaging',
  'TaskSwitcherWnd',
  'TaskSwitcherOverlayWnd',
  'DesktopProxyWnd',
  'TDesktopWnd',
  'DeskGoDesktopWnd',
  // The "no foreground window" placeholder some shell versions use.
  'no_active_wnd'
])

// Lowercase executable names of OS shell surfaces, desktop organizers/fences,
// live wallpapers, and transparent HUD overlays that routinely cover the whole
// monitor without WS_CAPTION/WS_THICKFRAME when the user switches to the desktop.
const DESKTOP_OVERLAY_PROCESSES = new Set([
  // Windows Shell / Start / Search / Input overlays
  'searchhost.exe',
  'searchapp.exe',
  'shellexperiencehost.exe',
  'startmenuexperiencehost.exe',
  'shellhost.exe',
  'textinputhost.exe',
  'lockapp.exe',
  // Desktop organizers / fences (e.g. Tencent DeskGo / DesktopMgr64, Coodesker, Fences, YuanQi)
  'desktopmgr64.exe',
  'desktopmgr.exe',
  'deskgo.exe',
  'desktopaitaskcenter.exe',
  'coodesker.exe',
  'fences.exe',
  'yuanqidesktop.exe',
  'cheetahdesktop.exe',
  '360desktop.exe',
  '360desktoplite.exe',
  // Live wallpaper engines
  'wallpaper32.exe',
  'wallpaper64.exe',
  'lively.exe',
  'webwallpaper32.exe',
  // GPU / system HUD overlays (never the game itself)
  'nvidia overlay.exe',
  'nvidia share.exe',
  'gamebar.exe',
  'rtss.exe'
])

// Native 3D/game engine top-level window classes that are never normal desktop
// chrome (browsers, IDEs, chat apps). When covering the full physical monitor
// on an auto-hidden-taskbar display (`rcWork == rcMonitor`), treat them as
// fullscreen/borderless games even if `isZoomed` or frame bits remain set.
const KNOWN_GAME_WINDOW_CLASSES = new Set([
  'UnityWndClass',
  'UnrealWindow',
  'LaunchUnrealUWindowsClient',
  'Valve001',
  'RiotWindowClass',
  'CryENGINE',
  'GLFW30'
])

// Win32 window style bits. Note: WS_CAPTION (0x00C00000) is the combination of
// WS_BORDER (0x00800000) | WS_DLGFRAME (0x00400000), so checking for a caption
// MUST test `(style & WS_CAPTION) === WS_CAPTION`, not `!== 0`.
const WS_CAPTION = 0x00c00000
const WS_SYSMENU = 0x00080000
const WS_THICKFRAME = 0x00040000
const WS_MINIMIZEBOX = 0x00020000
const WS_MAXIMIZEBOX = 0x00010000

const WS_EX_TRANSPARENT = 0x00000020
const WS_EX_TOOLWINDOW = 0x00000080
const WS_EX_LAYERED = 0x00080000

const DWMWA_CLOAKED = 14
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
const MONITOR_DEFAULTTONEAREST = 2

/** Physical pixel tolerance for monitor-edge alignment checks. */
const MONITOR_EDGE_TOLERANCE_PX = 2
/** Minimum difference between rcMonitor and rcWork to consider a taskbar visible. */
const TASKBAR_MARGIN_THRESHOLD_PX = 4

export interface FullscreenRect {
  left: number
  top: number
  right: number
  bottom: number
}

export interface FullscreenWindowSample {
  className: string
  windowRect: FullscreenRect
  clientRect?: FullscreenRect
  monitorRect: FullscreenRect
  workRect: FullscreenRect
  style: number
  exStyle?: number
  isZoomed: boolean
  isMinimized: boolean
  isVisible: boolean
  isCloaked?: boolean
  isOwnProcess: boolean
  processName?: string
}

export interface FullscreenVerdict {
  isFullscreen: boolean
  isExclusiveD3d: boolean
}

function isDesktopOrOverlayWindow(sample: FullscreenWindowSample): boolean {
  if (sample.isOwnProcess) return true
  if (DESKTOP_SHELL_CLASSES.has(sample.className)) return true

  const proc = (sample.processName ?? '').trim().toLowerCase()
  if (proc) {
    if (DESKTOP_OVERLAY_PROCESSES.has(proc)) return true
    // Non-folder explorer.exe surfaces (desktop, taskbar, task view, flyouts)
    // are always shell UI; only CabinetWClass is an actual File Explorer window.
    if (proc === 'explorer.exe' && sample.className !== 'CabinetWClass') return true
  }

  const ex = sample.exStyle ?? 0
  // Auxiliary tool overlays and click-through layered HUDs are never fullscreen games.
  if ((ex & WS_EX_TOOLWINDOW) !== 0) return true
  if ((ex & WS_EX_LAYERED) !== 0 && (ex & WS_EX_TRANSPARENT) !== 0) return true

  return false
}

/**
 * Pure, unit-testable evaluator that decides whether a foreground window sample
 * represents a true fullscreen app/game/video rather than a normal maximized
 * desktop window or OS shell surface.
 */
export function evaluateFullscreenWindow(sample: FullscreenWindowSample): boolean {
  if (!sample.isVisible || sample.isMinimized || sample.isCloaked || isDesktopOrOverlayWindow(sample)) {
    return false
  }

  const { windowRect, clientRect, monitorRect, workRect, style, isZoomed } = sample
  const monW = monitorRect.right - monitorRect.left
  const monH = monitorRect.bottom - monitorRect.top
  if (monW <= 0 || monH <= 0) return false

  const winW = windowRect.right - windowRect.left
  const winH = windowRect.bottom - windowRect.top
  if (winW <= 0 || winH <= 0) return false

  const coversMonitor =
    windowRect.left <= monitorRect.left + MONITOR_EDGE_TOLERANCE_PX &&
    windowRect.top <= monitorRect.top + MONITOR_EDGE_TOLERANCE_PX &&
    windowRect.right >= monitorRect.right - MONITOR_EDGE_TOLERANCE_PX &&
    windowRect.bottom >= monitorRect.bottom - MONITOR_EDGE_TOLERANCE_PX

  if (!coversMonitor) return false

  const hasVisibleTaskbar =
    workRect.left > monitorRect.left + TASKBAR_MARGIN_THRESHOLD_PX ||
    workRect.top > monitorRect.top + TASKBAR_MARGIN_THRESHOLD_PX ||
    workRect.right < monitorRect.right - TASKBAR_MARGIN_THRESHOLD_PX ||
    workRect.bottom < monitorRect.bottom - TASKBAR_MARGIN_THRESHOLD_PX

  // When a taskbar is visible on this monitor, normal maximized desktop apps
  // are bounded by rcWork and cannot cover the taskbar. Any foreground window
  // spanning the entire rcMonitor (over the taskbar) is genuinely fullscreen —
  // including borderless games that keep WS_CAPTION|WS_THICKFRAME + WM_NCCALCSIZE.
  if (hasVisibleTaskbar) {
    return true
  }

  // Known game-engine surfaces (e.g. Unity `UnityWndClass` / Genshin Impact,
  // Unreal `UnrealWindow`) spanning the full physical monitor are genuinely
  // fullscreen/borderless games even when the taskbar is auto-hidden and the
  // window reports `isZoomed` or retains caption/frame bits.
  if (KNOWN_GAME_WINDOW_CLASSES.has(sample.className)) {
    return true
  }

  // On monitors without a visible taskbar (auto-hidden taskbar or secondary
  // monitor without taskbar), a normal maximized app also spans rcMonitor.
  // Distinguish it by checking for a standard title bar + sizing frame OR a
  // maximized custom-titlebar desktop window (Electron/Qt/WPF/WeChat/WinUI).
  const hasFullCaption = (style & WS_CAPTION) === WS_CAPTION
  const hasThickFrame = (style & WS_THICKFRAME) !== 0
  const hasWindowChromeControls =
    (style & WS_MAXIMIZEBOX) !== 0 ||
    (style & WS_MINIMIZEBOX) !== 0 ||
    (style & WS_SYSMENU) !== 0

  if (isZoomed && hasThickFrame && (hasFullCaption || hasWindowChromeControls)) {
    return false
  }

  if (!hasFullCaption || !hasThickFrame) {
    return true
  }

  // Some borderless games keep WS_CAPTION|WS_THICKFRAME but zero out the
  // non-client area via WM_NCCALCSIZE without maximizing (`!isZoomed`).
  if (!isZoomed && clientRect) {
    const clientW = clientRect.right - clientRect.left
    const clientH = clientRect.bottom - clientRect.top
    if (
      clientW >= monW - MONITOR_EDGE_TOLERANCE_PX &&
      clientH >= monH - MONITOR_EDGE_TOLERANCE_PX
    ) {
      return true
    }
  }

  return false
}

/**
 * Combines `SHQueryUserNotificationState` with the live foreground window
 * sample.
 *
 * Critical real-world behavior on Windows 10/11: when a D3D fullscreen game
 * (e.g. VALORANT, CS2, UE/DX11/DX12 titles with FSO) is left running in the
 * background after the user Alt+Tabs or presses Win+D back to the desktop,
 * `SHQueryUserNotificationState()` frequently keeps reporting
 * `QUNS_RUNNING_D3D_FULL_SCREEN` (3). Blindly trusting state 3 freezes Eave
 * on the desktop until the game process exits.
 *
 * Cross-checking the foreground window guarantees:
 *   - Game in foreground (exclusive, stretched aspect, or borderless) -> true.
 *   - User Alt+Tabbed / Win+D'd back to desktop, organizer, or any normal
 *     desktop window -> false immediately, even if state 3 lingers.
 */
export function evaluateFullscreenVerdict(
  state: number,
  sample: FullscreenWindowSample | null
): FullscreenVerdict {
  if (state === QUNS_RUNNING_D3D_FULL_SCREEN) {
    // Transient null foreground during an exclusive D3D mode switch: stay suppressed.
    if (!sample) {
      return { isFullscreen: true, isExclusiveD3d: true }
    }
    if (!sample.isVisible || sample.isMinimized || sample.isCloaked || isDesktopOrOverlayWindow(sample)) {
      return { isFullscreen: false, isExclusiveD3d: false }
    }
    if (evaluateFullscreenWindow(sample)) {
      return { isFullscreen: true, isExclusiveD3d: true }
    }
    // Tolerate letterboxed/pillarboxed exclusive D3D windows whose windowRect
    // covers most of the monitor without standard titlebar chrome.
    const monW = sample.monitorRect.right - sample.monitorRect.left
    const monH = sample.monitorRect.bottom - sample.monitorRect.top
    const winW = sample.windowRect.right - sample.windowRect.left
    const winH = sample.windowRect.bottom - sample.windowRect.top
    const hasFullCaption = (sample.style & WS_CAPTION) === WS_CAPTION
    const hasThickFrame = (sample.style & WS_THICKFRAME) !== 0
    if (
      !sample.isZoomed &&
      (!hasFullCaption || !hasThickFrame) &&
      monW > 0 &&
      monH > 0 &&
      winW >= monW * 0.7 &&
      winH >= monH * 0.7
    ) {
      return { isFullscreen: true, isExclusiveD3d: true }
    }
    return { isFullscreen: false, isExclusiveD3d: false }
  }

  if (state === QUNS_PRESENTATION_MODE) {
    if (sample && isDesktopOrOverlayWindow(sample)) {
      return { isFullscreen: false, isExclusiveD3d: false }
    }
    return { isFullscreen: true, isExclusiveD3d: false }
  }

  if (
    state === QUNS_BUSY ||
    state === QUNS_ACCEPTS_NOTIFICATIONS ||
    state === QUNS_APP ||
    state === QUNS_QUIET_TIME ||
    state < 0
  ) {
    return {
      isFullscreen: sample ? evaluateFullscreenWindow(sample) : false,
      isExclusiveD3d: false
    }
  }

  return { isFullscreen: false, isExclusiveD3d: false }
}

type ShQueryFn = (pquns: [number]) => number
type GetForegroundWindowFn = () => number
type GetClassNameFn = (hwnd: number, buf: Buffer, maxCount: number) => number
type GetRectBufFn = (hwnd: number, out: Buffer) => boolean
type GetWindowLongFn = (hwnd: number, index: number) => number
type MonitorFromWindowFn = (hwnd: number, flags: number) => number
type GetMonitorInfoFn = (hMonitor: number, lpmi: Buffer) => boolean
type BoolHwndFn = (hwnd: number) => boolean
type GetWindowThreadProcessIdFn = (hwnd: number, pidBuf: Buffer) => number
type DwmGetWindowAttributeIntFn = (hwnd: number, attr: number, out: [number], cb: number) => number
type OpenProcessFn = (dwDesiredAccess: number, bInheritHandle: boolean, dwProcessId: number) => number
type QueryFullProcessImageNameWFn = (hProcess: number, dwFlags: number, lpExeName: Buffer, lpdwSize: Buffer) => boolean
type CloseHandleFn = (hObject: number) => boolean

let shQueryFn: ShQueryFn | null = null
let getForegroundWindowFn: GetForegroundWindowFn | null = null
let getClassNameFn: GetClassNameFn | null = null
let getWindowRectFn: GetRectBufFn | null = null
let getClientRectFn: GetRectBufFn | null = null
let getWindowLongFn: GetWindowLongFn | null = null
let monitorFromWindowFn: MonitorFromWindowFn | null = null
let getMonitorInfoFn: GetMonitorInfoFn | null = null
let isZoomedFn: BoolHwndFn | null = null
let isIconicFn: BoolHwndFn | null = null
let isWindowVisibleFn: BoolHwndFn | null = null
let getWindowThreadProcessIdFn: GetWindowThreadProcessIdFn | null = null
let dwmGetWindowAttributeFn: DwmGetWindowAttributeIntFn | null = null
let openProcessFn: OpenProcessFn | null = null
let queryFullProcessImageNameFn: QueryFullProcessImageNameWFn | null = null
let closeHandleFn: CloseHandleFn | null = null

if (process.platform === 'win32') {
  try {
    const shell32 = koffi.load('shell32.dll')
    shQueryFn = shell32.func('int SHQueryUserNotificationState(_Out_ int *pquns)') as ShQueryFn
    console.log('[Fullscreen] Loaded SHQueryUserNotificationState via koffi')
  } catch (err) {
    console.error('[Fullscreen] koffi shell32 load failed — fullscreen detection disabled:', err)
  }

  try {
    const user32 = koffi.load('user32.dll')
    getForegroundWindowFn = user32.func('uintptr_t GetForegroundWindow()') as GetForegroundWindowFn
    getClassNameFn = user32.func('int GetClassNameA(uintptr_t hWnd, _Out_ char *lpClassName, int nMaxCount)') as GetClassNameFn
    getWindowRectFn = user32.func('bool GetWindowRect(uintptr_t hWnd, uint8_t *lpRect)') as GetRectBufFn
    getClientRectFn = user32.func('bool GetClientRect(uintptr_t hWnd, uint8_t *lpRect)') as GetRectBufFn
    getWindowLongFn = user32.func('int GetWindowLongW(uintptr_t hWnd, int nIndex)') as GetWindowLongFn
    monitorFromWindowFn = user32.func('uintptr_t MonitorFromWindow(uintptr_t hWnd, uint32 dwFlags)') as MonitorFromWindowFn
    getMonitorInfoFn = user32.func('bool GetMonitorInfoW(uintptr_t hMonitor, uint8_t *lpmi)') as GetMonitorInfoFn
    isZoomedFn = user32.func('bool IsZoomed(uintptr_t hWnd)') as BoolHwndFn
    isIconicFn = user32.func('bool IsIconic(uintptr_t hWnd)') as BoolHwndFn
    isWindowVisibleFn = user32.func('bool IsWindowVisible(uintptr_t hWnd)') as BoolHwndFn
    getWindowThreadProcessIdFn = user32.func(
      'uint32 GetWindowThreadProcessId(uintptr_t hWnd, uint8_t *lpdwProcessId)'
    ) as GetWindowThreadProcessIdFn
  } catch (err) {
    console.error('[Fullscreen] koffi user32 load failed:', err)
  }

  try {
    const dwmapi = koffi.load('dwmapi.dll')
    dwmGetWindowAttributeFn = dwmapi.func(
      'long DwmGetWindowAttribute(uintptr_t hWnd, uint32 dwAttribute, _Out_ int *pvAttribute, uint32 cbAttribute)'
    ) as DwmGetWindowAttributeIntFn
  } catch { /* optional */ }

  try {
    const kernel32 = koffi.load('kernel32.dll')
    openProcessFn = kernel32.func(
      'uintptr_t OpenProcess(uint32 dwDesiredAccess, bool bInheritHandle, uint32 dwProcessId)'
    ) as OpenProcessFn
    queryFullProcessImageNameFn = kernel32.func(
      'bool QueryFullProcessImageNameW(uintptr_t hProcess, uint32 dwFlags, uint8_t *lpExeName, uint8_t *lpdwSize)'
    ) as QueryFullProcessImageNameWFn
    closeHandleFn = kernel32.func('bool CloseHandle(uintptr_t hObject)') as CloseHandleFn
  } catch { /* optional */ }
}

/** Tiny last-window caches to avoid repeating OpenProcess / GetClassName on unchanged foreground windows. */
let cachedProcLookup: { hwnd: number; pid: number; name: string } | null = null
let cachedClassLookup: { hwnd: number; name: string } | null = null

/** Reusable zero-allocation Win32 scratch buffers for the periodic fullscreen monitor. */
const PROC_NAME_MAX_CHARS = 512
const procNameBuf = Buffer.allocUnsafe(PROC_NAME_MAX_CHARS * 2)
const procSizeBuf = Buffer.allocUnsafe(4)
const pidBuf = Buffer.allocUnsafe(4)
const classBuf = Buffer.allocUnsafe(256)
const winRectBuf = Buffer.allocUnsafe(16)
const clientRectBuf = Buffer.allocUnsafe(16)
const monitorInfoBuf = Buffer.allocUnsafe(40)
const cloakedOut: [number] = [0]
const stateOut: [number] = [0]

function processNameForHwnd(hwnd: number, pid: number): string {
  if (!hwnd || !pid || !openProcessFn || !queryFullProcessImageNameFn || !closeHandleFn) return ''
  if (cachedProcLookup && cachedProcLookup.hwnd === hwnd && cachedProcLookup.pid === pid) {
    return cachedProcLookup.name
  }
  let name = ''
  try {
    const hProc = Number(openProcessFn(PROCESS_QUERY_LIMITED_INFORMATION, false, pid))
    if (hProc) {
      try {
        procSizeBuf.writeUInt32LE(PROC_NAME_MAX_CHARS, 0)
        if (queryFullProcessImageNameFn(hProc, 0, procNameBuf, procSizeBuf)) {
          const len = procSizeBuf.readUInt32LE(0)
          if (len > 0) {
            name = basename(procNameBuf.toString('utf16le', 0, len * 2)).toLowerCase()
          }
        }
      } finally {
        try { closeHandleFn(hProc) } catch { /* ignore */ }
      }
    }
  } catch {
    name = ''
  }
  cachedProcLookup = { hwnd, pid, name }
  return name
}

function isWindowCloaked(hwnd: number): boolean {
  if (!hwnd || !dwmGetWindowAttributeFn) return false
  try {
    cloakedOut[0] = 0
    const hr = dwmGetWindowAttributeFn(hwnd, DWMWA_CLOAKED, cloakedOut, 4)
    return hr === 0 && cloakedOut[0] !== 0
  } catch {
    return false
  }
}

let isFullscreenActiveCache = false
let isExclusiveD3dCache = false
let checkTimer: ReturnType<typeof setInterval> | null = null
let onFullscreenDetectedFn: (() => void) | null = null
let onFullscreenChangedFn: ((active: boolean, exclusiveD3d: boolean) => void) | null = null

export function registerFullscreenActiveListener(fn: () => void): void {
  onFullscreenDetectedFn = fn
}

export function registerFullscreenChangeListener(
  fn: (active: boolean, exclusiveD3d: boolean) => void
): void {
  onFullscreenChangedFn = fn
}

function readRect(buf: Buffer, offset = 0): FullscreenRect {
  return {
    left: buf.readInt32LE(offset),
    top: buf.readInt32LE(offset + 4),
    right: buf.readInt32LE(offset + 8),
    bottom: buf.readInt32LE(offset + 12)
  }
}

function classNameForHwnd(hwnd: number): string {
  if (!hwnd || !getClassNameFn) return ''
  if (cachedClassLookup && cachedClassLookup.hwnd === hwnd) {
    return cachedClassLookup.name
  }
  try {
    const len = getClassNameFn(hwnd, classBuf, 256)
    const name = len > 0 ? classBuf.toString('utf8', 0, len).trim() : ''
    cachedClassLookup = { hwnd, name }
    return name
  } catch {
    return ''
  }
}

/** Window class of the current foreground window ('' when unreadable). */
function foregroundClassName(): string {
  if (!getForegroundWindowFn) return ''
  try {
    const hwnd = getForegroundWindowFn()
    return classNameForHwnd(hwnd)
  } catch {
    return ''
  }
}

function getMonitorBoundsForHwnd(
  hwnd: number,
  windowRect: FullscreenRect
): { monitorRect: FullscreenRect; workRect: FullscreenRect } | null {
  if (monitorFromWindowFn && getMonitorInfoFn) {
    try {
      const hMon = monitorFromWindowFn(hwnd, MONITOR_DEFAULTTONEAREST)
      if (hMon) {
        // Win32 MONITORINFO: 40 bytes (cbSize:u32, rcMonitor:16B, rcWork:16B, dwFlags:u32)
        monitorInfoBuf.writeUInt32LE(40, 0)
        if (getMonitorInfoFn(hMon, monitorInfoBuf)) {
          return {
            monitorRect: readRect(monitorInfoBuf, 4),
            workRect: readRect(monitorInfoBuf, 20)
          }
        }
      }
    } catch { /* fall through to Electron display lookup */ }
  }

  // Fallback when GetMonitorInfoW is unavailable
  try {
    const hasDipToScreen = typeof screen.dipToScreenRect === 'function'
    let bestDisplay: { monitorRect: FullscreenRect; workRect: FullscreenRect; overlap: number } | null = null
    for (const display of screen.getAllDisplays()) {
      const scale = display.scaleFactor || 1
      const phys = hasDipToScreen
        ? screen.dipToScreenRect(null, display.bounds)
        : {
            x: Math.round(display.bounds.x * scale),
            y: Math.round(display.bounds.y * scale),
            width: Math.round(display.bounds.width * scale),
            height: Math.round(display.bounds.height * scale)
          }
      const workPhys = hasDipToScreen
        ? screen.dipToScreenRect(null, display.workArea)
        : {
            x: Math.round(display.workArea.x * scale),
            y: Math.round(display.workArea.y * scale),
            width: Math.round(display.workArea.width * scale),
            height: Math.round(display.workArea.height * scale)
          }
      const monitorRect: FullscreenRect = {
        left: phys.x,
        top: phys.y,
        right: phys.x + phys.width,
        bottom: phys.y + phys.height
      }
      const workRect: FullscreenRect = {
        left: workPhys.x,
        top: workPhys.y,
        right: workPhys.x + workPhys.width,
        bottom: workPhys.y + workPhys.height
      }
      const ow = Math.max(0, Math.min(windowRect.right, monitorRect.right) - Math.max(windowRect.left, monitorRect.left))
      const oh = Math.max(0, Math.min(windowRect.bottom, monitorRect.bottom) - Math.max(windowRect.top, monitorRect.top))
      const overlap = ow * oh
      if (!bestDisplay || overlap > bestDisplay.overlap) {
        bestDisplay = { monitorRect, workRect, overlap }
      }
    }
    return bestDisplay ? { monitorRect: bestDisplay.monitorRect, workRect: bestDisplay.workRect } : null
  } catch {
    return null
  }
}

/**
 * Read a complete Win32 snapshot of the current foreground window.
 *
 * Returns `null` ONLY when there is no foreground window (hwnd === 0) or the
 * Win32 APIs cannot read it. For desktop/shell/minimized/own-process windows
 * it still returns a populated sample so `evaluateFullscreenVerdict()` can
 * distinguish "user Alt+Tabbed back to desktop while D3D state=3 lingers"
 * from "transient null hwnd during an exclusive D3D mode switch".
 */
function readForegroundWindowSample(): FullscreenWindowSample | null {
  if (!getForegroundWindowFn || !getWindowRectFn || !getWindowLongFn) return null
  try {
    const hwnd = getForegroundWindowFn()
    if (!hwnd) return null

    let pid = 0
    if (getWindowThreadProcessIdFn) {
      pidBuf.writeUInt32LE(0, 0)
      getWindowThreadProcessIdFn(hwnd, pidBuf)
      pid = pidBuf.readUInt32LE(0)
    }
    const isOwnProcess = pid !== 0 && pid === process.pid
    const isVisible = isWindowVisibleFn ? Boolean(isWindowVisibleFn(hwnd)) : true
    const isMinimized = isIconicFn ? Boolean(isIconicFn(hwnd)) : false
    const isCloaked = isWindowCloaked(hwnd)
    const className = classNameForHwnd(hwnd)
    const processName = isOwnProcess ? '' : processNameForHwnd(hwnd, pid)
    const style = getWindowLongFn(hwnd, -16) // GWL_STYLE
    const exStyle = getWindowLongFn(hwnd, -20) // GWL_EXSTYLE
    const isZoomed = isZoomedFn ? Boolean(isZoomedFn(hwnd)) : false

    const zeroRect: FullscreenRect = { left: 0, top: 0, right: 0, bottom: 0 }
    if (isOwnProcess || !isVisible || isMinimized || isCloaked || DESKTOP_SHELL_CLASSES.has(className)) {
      return {
        className,
        windowRect: zeroRect,
        monitorRect: zeroRect,
        workRect: zeroRect,
        style,
        exStyle,
        isZoomed,
        isMinimized,
        isVisible,
        isCloaked,
        isOwnProcess,
        processName
      }
    }

    const windowRect = getWindowRectFn(hwnd, winRectBuf) ? readRect(winRectBuf, 0) : zeroRect
    const monitor = getMonitorBoundsForHwnd(hwnd, windowRect) ?? {
      monitorRect: zeroRect,
      workRect: zeroRect
    }

    let clientRect: FullscreenRect | undefined
    if (getClientRectFn && getClientRectFn(hwnd, clientRectBuf)) {
      clientRect = readRect(clientRectBuf, 0)
    }

    return {
      className,
      windowRect,
      clientRect,
      monitorRect: monitor.monitorRect,
      workRect: monitor.workRect,
      style,
      exStyle,
      isZoomed,
      isMinimized,
      isVisible,
      isCloaked,
      isOwnProcess,
      processName
    }
  } catch {
    return null
  }
}

/**
 * Synchronously query the notification state via the loaded koffi function.
 * Returns the QUERY_USER_NOTIFICATION_STATE integer, or -1 on any error.
 */
function queryNotificationState(): number {
  if (!shQueryFn) return -1
  try {
    stateOut[0] = 0
    const hr = shQueryFn(stateOut)
    // hr === 0 means S_OK
    return hr === 0 ? stateOut[0] : -1
  } catch {
    return -1
  }
}

export function isFullscreenAppActive(): boolean {
  return isFullscreenActiveCache
}

export function isExclusiveFullscreenActive(): boolean {
  return isExclusiveD3dCache
}

/**
 * Diagnostic snapshot of the live inputs to the suppression decision.
 */
export function fullscreenDiagnostics(): {
  suppress: boolean
  state: number
  fg: string
  proc: string
  fullscreenWindow: boolean
} {
  const sample = readForegroundWindowSample()
  return {
    suppress: isFullscreenActiveCache,
    state: queryNotificationState(),
    fg: sample?.className || foregroundClassName(),
    proc: sample?.processName || '',
    fullscreenWindow: sample ? evaluateFullscreenWindow(sample) : false
  }
}

export function triggerFullscreenCheck(): void {
  if (process.platform !== 'win32') return
  const state = queryNotificationState()
  const sample = readForegroundWindowSample()
  const { isFullscreen: isNowFullscreen, isExclusiveD3d } = evaluateFullscreenVerdict(state, sample)

  const prevFullscreen = isFullscreenActiveCache
  isFullscreenActiveCache = isNowFullscreen
  isExclusiveD3dCache = isExclusiveD3d

  if (isNowFullscreen && !prevFullscreen) {
    onFullscreenDetectedFn?.()
    onFullscreenChangedFn?.(true, isExclusiveD3d)
  } else if (!isNowFullscreen && prevFullscreen) {
    onFullscreenChangedFn?.(false, false)
  }
}

/**
 * Re-evaluate right now and return the fresh verdict.
 *
 * Called before both silencing and arming the edge detector so entering or
 * leaving a fullscreen game takes effect immediately (0 ms lag).
 */
export function recheckFullscreenNow(): boolean {
  triggerFullscreenCheck()
  return isFullscreenActiveCache
}

/**
 * Start the periodic fullscreen monitor.
 *
 * 800 ms — fast enough that leaving a game restores the shelf immediately,
 * and negligible on battery (a few <1µs in-process Win32 calls).
 */
const FULLSCREEN_CHECK_INTERVAL_MS = 800

export function startFullscreenMonitor(): void {
  if (process.platform !== 'win32') return
  if (checkTimer !== null) return

  triggerFullscreenCheck() // seed cache immediately
  checkTimer = setInterval(triggerFullscreenCheck, FULLSCREEN_CHECK_INTERVAL_MS)
}

export function stopFullscreenMonitor(): void {
  if (checkTimer !== null) {
    clearInterval(checkTimer)
    checkTimer = null
  }
  isFullscreenActiveCache = false
  isExclusiveD3dCache = false
}
