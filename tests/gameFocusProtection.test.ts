import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { evaluateFullscreenWindow, evaluateFullscreenVerdict } from '../electron/main/fullscreen'
import { buildCursorInfoBuffer, parseCursorInfoHidden } from '../electron/main/win32Native'
import { shouldAbortForegroundRestore } from '../electron/main/window'

const REPO = join(__dirname, '..')
const readRepo = (rel: string) => readFileSync(join(REPO, rel), 'utf8')

describe('game & automation foreground protection (BetterGI / Genshin Impact compatibility)', () => {
  it('treats full-monitor Unity/Unreal game windows as fullscreen even on auto-hidden taskbar with isZoomed=true', () => {
    const mon = { left: 0, top: 0, right: 1920, bottom: 1080 }
    const WS_CAPTION = 0x00c00000
    const WS_THICKFRAME = 0x00040000

    // Genshin Impact (YuanShen.exe / UnityWndClass) spanning 1920x1080 on an auto-hidden taskbar monitor
    expect(
      evaluateFullscreenWindow({
        className: 'UnityWndClass',
        windowRect: mon,
        clientRect: mon,
        monitorRect: mon,
        workRect: mon,
        style: WS_CAPTION | WS_THICKFRAME,
        isZoomed: true,
        isMinimized: false,
        isVisible: true,
        isOwnProcess: false,
        processName: 'yuanshen.exe'
      })
    ).toBe(true)

    expect(
      evaluateFullscreenVerdict(5, {
        className: 'UnityWndClass',
        windowRect: mon,
        clientRect: mon,
        monitorRect: mon,
        workRect: mon,
        style: WS_CAPTION | WS_THICKFRAME,
        isZoomed: true,
        isMinimized: false,
        isVisible: true,
        isOwnProcess: false,
        processName: 'yuanshen.exe'
      }).isFullscreen
    ).toBe(true)

    // Unreal Engine game on auto-hidden taskbar with isZoomed=true -> fullscreen
    expect(
      evaluateFullscreenWindow({
        className: 'UnrealWindow',
        windowRect: mon,
        clientRect: mon,
        monitorRect: mon,
        workRect: mon,
        style: WS_CAPTION | WS_THICKFRAME,
        isZoomed: true,
        isMinimized: false,
        isVisible: true,
        isOwnProcess: false
      })
    ).toBe(true)

    // Regular desktop browser maximized on auto-hidden taskbar MUST still remain non-fullscreen
    expect(
      evaluateFullscreenWindow({
        className: 'Chrome_WidgetWin_1',
        windowRect: mon,
        clientRect: mon,
        monitorRect: mon,
        workRect: mon,
        style: WS_CAPTION | WS_THICKFRAME,
        isZoomed: true,
        isMinimized: false,
        isVisible: true,
        isOwnProcess: false,
        processName: 'msedge.exe'
      })
    ).toBe(false)
  })

  it('builds valid Win32 CURSORINFO buffers and detects hidden 3D game cursors while failing open on API errors', () => {
    const buf64 = buildCursorInfoBuffer(true)
    expect(buf64.length).toBe(24)
    expect(buf64.readUInt32LE(0)).toBe(24)

    const buf32 = buildCursorInfoBuffer(false)
    expect(buf32.length).toBe(20)
    expect(buf32.readUInt32LE(0)).toBe(20)

    // CURSOR_SHOWING (0x1) set -> cursor visible (not hidden)
    buf64.writeUInt32LE(0x00000001, 4)
    expect(parseCursorInfoHidden(buf64, true)).toBe(false)

    // flags === 0 (e.g. Genshin Impact 3D camera mode) -> cursor hidden
    buf64.writeUInt32LE(0x00000000, 4)
    expect(parseCursorInfoHidden(buf64, true)).toBe(true)

    // CURSOR_SUPPRESSED (0x2, without CURSOR_SHOWING) -> cursor hidden
    buf64.writeUInt32LE(0x00000002, 4)
    expect(parseCursorInfoHidden(buf64, true)).toBe(true)

    // GetCursorInfo failed (ok=false, e.g. non-interactive desktop) -> fail open (visible)
    buf64.writeUInt32LE(0x00000000, 4)
    expect(parseCursorInfoHidden(buf64, false)).toBe(false)
  })

  it('aborts non-paste foreground restore retries whenever another external app already took focus', () => {
    const SELF = 0x1000
    const STALE_BETTERGI = 0x2000
    const GENSHIN = 0x3000

    // Genshin took focus during release-repair retry -> MUST abort instead of yanking focus back to BetterGI
    expect(shouldAbortForegroundRestore(GENSHIN, STALE_BETTERGI, SELF, true)).toBe(true)

    // Foreground is still Eave itself -> continue restoring
    expect(shouldAbortForegroundRestore(SELF, STALE_BETTERGI, SELF, true)).toBe(false)

    // Foreground is null (0) -> continue restoring
    expect(shouldAbortForegroundRestore(0, STALE_BETTERGI, SELF, true)).toBe(false)

    // Foreground is already the target -> do not treat as "other external"
    expect(shouldAbortForegroundRestore(STALE_BETTERGI, STALE_BETTERGI, SELF, true)).toBe(false)

    // Explicit paste restore (abortIfOtherExternalActive=false) still allowed
    expect(shouldAbortForegroundRestore(GENSHIN, STALE_BETTERGI, SELF, false)).toBe(false)
  })

  it('enforces non-activating overlay surfacing, passive popUpAndRetract, hidden-cursor guard, and clean tray/second-instance focus', () => {
    const winSrc = readRepo('electron/main/window.ts')
    // Surfaces with WS_EX_NOACTIVATE + WS_EX_TOOLWINDOW before showInactive
    expect(winSrc).toContain('function showOverlayWindowInactive')
    // Guards hover edge against hidden 3D game cursors
    expect(winSrc).toContain('isNonDragMouseButtonDown() || isCursorHidden()')
    // Passive location confirmation pop-up never steals OS focus
    expect(winSrc).toContain("sendToMainWindow('window:toggle', true, { focus: false })")
    // Rejects unexpected OS activation when focus was not requested
    expect(winSrc).toContain('unexpected-focus-return')
    // Release repair aborts if another external app (e.g. Genshin) already became foreground
    expect(winSrc).toContain('abortIfOtherExternalActive: true')
    // Hides before clearing topmost so Z-order never shuffles while visible
    expect(winSrc).toContain('mainWindow.hide()\n        mainWindow.setAlwaysOnTop(false)')

    const appSrc = readRepo('src/App.tsx')
    expect(appSrc).toContain('options?.focus !== false')

    const traySrc = readRepo('electron/main/tray.ts')
    expect(traySrc).not.toContain('getMainWindow()?.focus()')

    const indexSrc = readRepo('electron/main/index.ts')
    expect(indexSrc).not.toContain('getMainWindow()?.focus()')
  })
})
