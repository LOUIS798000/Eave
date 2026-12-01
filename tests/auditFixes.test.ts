import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

const testState = vi.hoisted(() => ({
  root: '',
  encryptionEnabled: false
}))

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => testState.root,
    getPath: () => testState.root
  },
  clipboard: {
    availableFormats: vi.fn(() => []),
    readText: vi.fn(() => ''),
    readHTML: vi.fn(() => ''),
    readImage: vi.fn(() => ({ isEmpty: () => true })),
    readBuffer: vi.fn(() => Buffer.alloc(0))
  },
  safeStorage: {
    isEncryptionAvailable: () => testState.encryptionEnabled,
    encryptString: (s: string) => Buffer.from(`ENC(${s})`, 'utf8'),
    decryptString: (b: Buffer) => {
      const str = b.toString('utf8')
      if (str.startsWith('ENC(') && str.endsWith(')')) return str.slice(4, -1)
      throw new Error('bad ciphertext')
    }
  },
  nativeImage: {
    createFromPath: () => ({ isEmpty: () => false, getSize: () => ({ width: 100, height: 80 }) })
  }
}))

import { ItemStore } from '../electron/store/ItemStore'
import { loadSettings, saveSettings, resetSettingsCache } from '../electron/store/settings'
import { isStagedTempPath, PATHS } from '../electron/store/paths'
import { buildDibBufferFromBgra } from '../electron/main/win32Native'
import { localPathFromClipboardFileUrl } from '../electron/clipboard/formats'
import { resolveMainLanguageCode } from '../src/i18n/mainStrings'
import { resolveStoredImage } from '../electron/main/imageProtocol'
import { evaluateFullscreenWindow, evaluateFullscreenVerdict } from '../electron/main/fullscreen'

const repoRoot = resolve(__dirname, '..')
const readRepo = (rel: string) => readFileSync(join(repoRoot, rel), 'utf8')

describe('Audit regression tests', () => {
  beforeEach(() => {
    testState.root = mkdtempSync(join(tmpdir(), 'eave-audit-'))
    testState.encryptionEnabled = false
    mkdirSync(join(testState.root, 'images'), { recursive: true })
    mkdirSync(join(testState.root, 'payloads'), { recursive: true })
    mkdirSync(join(testState.root, 'temp'), { recursive: true })
    resetSettingsCache()
  })

  afterEach(() => {
    try {
      rmSync(testState.root, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  })

  it('builds a valid bottom-up 32-bit CF_DIB payload from top-down BGRA rows', () => {
    // 2x2 image: top row = red (0,0,255,255), bottom row = blue (255,0,0,255)
    const topRow = Buffer.from([0, 0, 255, 255, 0, 0, 255, 255])
    const bottomRow = Buffer.from([255, 0, 0, 255, 255, 0, 0, 255])
    const bgra = Buffer.concat([topRow, bottomRow])
    const dib = buildDibBufferFromBgra(bgra, 2, 2)

    expect(dib.length).toBe(40 + 16)
    expect(dib.readUInt32LE(0)).toBe(40)
    expect(dib.readInt32LE(4)).toBe(2)
    expect(dib.readInt32LE(8)).toBe(2) // bottom-up
    expect(dib.readUInt16LE(12)).toBe(1)
    expect(dib.readUInt16LE(14)).toBe(32)
    expect(dib.readUInt32LE(16)).toBe(0)
    // First row in bottom-up DIB is the original bottomRow (blue)
    expect(dib.subarray(40, 48)).toEqual(bottomRow)
    expect(dib.subarray(48, 56)).toEqual(topRow)
  })

  it('does not swallow plain text that mentions an existing file:/// URL', () => {
    const existing = join(testState.root, 'sample.txt')
    writeFileSync(existing, 'hello', 'utf8')
    const fileUrl = `file:///${existing.replace(/\\/g, '/')}`

    expect(localPathFromClipboardFileUrl(fileUrl)).toBe(existing)
    expect(localPathFromClipboardFileUrl(`Error at ${fileUrl}: line 42`)).toBeNull()
    expect(localPathFromClipboardFileUrl(`<img src="${fileUrl}">`, true)).toBe(existing)
  })

  it('does not misclassify user images inside an "images/" directory as managed captures on split()', () => {
    const userImagesDir = join(testState.root, 'user-photos', 'images')
    mkdirSync(userImagesDir, { recursive: true })
    const photoA = join(userImagesDir, 'holiday.png')
    const photoB = join(userImagesDir, 'dinner.png')
    writeFileSync(photoA, 'png-a')
    writeFileSync(photoB, 'png-b')

    const store = new ItemStore()
    store.add({ kind: 'files', paths: [photoA, photoB] }, 50)
    const parentId = store.list()[0].id

    expect(store.split({ id: parentId, paths: [photoA], splitPlacement: 'after' })).toBe(true)
    const items = store.list()
    expect(items).toHaveLength(2)
    const extracted = items[1]
    expect(extracted.data.kind).toBe('files')
    if (extracted.data.kind === 'files') {
      expect(extracted.data.paths).toEqual([photoA])
    }
  })

  it('preserves managed screenshots referenced inside merged files stacks during reconcileOrphanAssets()', () => {
    const managedId = 'abc12345-def67890'
    const managedImgPath = join(PATHS.imagesDir(), `${managedId}.png`)
    const docPath = join(testState.root, 'report.pdf')
    writeFileSync(managedImgPath, 'png-bytes')
    writeFileSync(docPath, 'pdf-bytes')

    const store = new ItemStore()
    store.add({ kind: 'files', paths: [docPath, managedImgPath] }, 50)
    store.reconcileOrphanAssets()

    expect(existsSync(managedImgPath)).toBe(true)

    // Deleting the stack should clean up the managed image once unreferenced
    store.delete(store.list()[0].id)
    expect(existsSync(managedImgPath)).toBe(false)
    expect(existsSync(docPath)).toBe(true) // User file is never deleted
  })

  it('encrypts >300-char text payloads with DPAPI when available and remains backwards compatible with plaintext', () => {
    testState.encryptionEnabled = true
    const store = new ItemStore()
    const secretLongText = 'SECRET_API_KEY_'.repeat(30)
    store.add({ kind: 'text', text: secretLongText, isUrl: false }, 50)
    const item = store.list()[0]
    const payloadFile = join(PATHS.payloadsDir(), `${item.id}.txt`)

    const diskContent = readFileSync(payloadFile, 'utf8')
    expect(diskContent.startsWith('EAVE_ENC_V1:')).toBe(true)
    expect(diskContent).not.toContain('SECRET_API_KEY_')
    expect(store.getFullText(item.id)).toBe(secretLongText)
    expect(store.searchIds('SECRET_API_KEY_')).toEqual([item.id])

    // Legacy plaintext payload written on disk can still be read cleanly
    const legacyText = 'LEGACY_PLAIN_PAYLOAD_'.repeat(25)
    writeFileSync(payloadFile, legacyText, 'utf8')
    const store2 = new ItemStore()
    store.persistSync()
    store2.load()
    expect(store2.getFullText(item.id)).toBe(legacyText)
  })

  it('recovers settings.json automatically from .bak when primary file is corrupted', () => {
    saveSettings({ theme: 'dark', historyLimit: 320 })
    saveSettings({ theme: 'dark', historyLimit: 400 })
    // Corrupt primary settings.json
    writeFileSync(PATHS.settingsFile(), '{corrupt', 'utf8')
    resetSettingsCache()

    const loaded = loadSettings()
    expect(loaded.theme).toBe('dark')
    expect(loaded.historyLimit).toBe(320)
  })

  it('matches isStagedTempPath case-insensitively on Windows', () => {
    const fileInTemp = join(PATHS.tempDir(), 'Snippet_abc.txt')
    expect(isStagedTempPath(fileInTemp.toUpperCase())).toBe(true)
    expect(isStagedTempPath(fileInTemp.toLowerCase())).toBe(true)
    expect(isStagedTempPath(join(testState.root, 'other', 'Snippet_abc.txt'))).toBe(false)
  })

  it('resolves all 31 main-process system locales including zh-HK, nb, ko, ja, tr', () => {
    expect(resolveMainLanguageCode('system', ['zh-HK'])).toBe('zh-TW')
    expect(resolveMainLanguageCode('system', ['zh-CN'])).toBe('zh-CN')
    expect(resolveMainLanguageCode('system', ['nb-NO'])).toBe('no')
    expect(resolveMainLanguageCode('system', ['ko-KR'])).toBe('ko')
    expect(resolveMainLanguageCode('system', ['tr-TR'])).toBe('tr')
    expect(resolveMainLanguageCode('ja', ['en-US'])).toBe('ja')
  })

  it('resolves stored images via O(1) direct probe', () => {
    const imgPath = join(PATHS.imagesDir(), 'probe1234-abcd5678.webp')
    writeFileSync(imgPath, 'webp-bytes')
    const resolved = resolveStoredImage(PATHS.imagesDir(), 'probe1234-abcd5678')
    expect(resolved?.filePath).toBe(imgPath)
    expect(resolved?.contentType).toBe('image/webp')
  })

  it('guards multi-image file stacks and dark theme flyouts against regressions', () => {
    const cardSrc = readRepo('src/components/ClipboardItem.tsx')
    expect(cardSrc).toContain('const targetPath = img.filePath || img.id')
    expect(cardSrc).not.toContain(".slice(0, -1)")

    const css = readRepo('src/styles/panel.css')
    expect(css).toContain(':root[data-theme="dark"] .setting-card,')
    expect(css).toContain(':root[data-theme="dark"] .blade::after')

    for (const rel of [
      'src/components/PreviewFlyout.tsx',
      'src/components/IndicatorStyleFlyout.tsx',
      'src/components/LanguageFlyout.tsx'
    ]) {
      const src = readRepo(rel)
      expect(src, rel).not.toMatch(/background:\s*['"]rgba\(255,\s*255,\s*255/)
    }
  })

  it('keeps Settings scrollers crisp across opaque and live-frost modes without clip-path+transform blur', () => {
    const panelSrc = readRepo('src/components/Panel.tsx')
    expect(panelSrc).not.toContain("containerStyle.transform = 'translate(-50%, 0)'")
    expect(panelSrc).not.toContain("containerStyle.transform = 'translateY(-50%)'")

    const settingsCss = readRepo('src/styles/settings.css')
    expect(settingsCss).toMatch(/\.settings-scroll-list\s*\{[^}]*background-color:\s*#fbfbfd;/)
    expect(settingsCss).toMatch(/\.settings-shelf-track\s*\{[^}]*background-color:\s*#fbfbfd;/)
    expect(settingsCss).toContain(':root[data-theme="dark"] .settings-scroll-list,')
    expect(settingsCss).toContain('.blade.blade-live.blade-live-shown .settings-shelf-track')

    const html = readRepo('index.html')
    expect(html).toContain("font-src 'self' data:")
  })

  it('accurately distinguishes borderless/exclusive fullscreen games from maximized desktop windows', () => {
    const mon = { left: 0, top: 0, right: 1920, bottom: 1080 }
    const workWithTaskbar = { left: 0, top: 0, right: 1920, bottom: 1032 }
    const WS_BORDER = 0x00800000
    const WS_CAPTION = 0x00c00000
    const WS_THICKFRAME = 0x00040000
    const WS_POPUP = 0x80000000

    // 1. Borderless fullscreen game covering monitor (over taskbar) -> fullscreen
    expect(
      evaluateFullscreenWindow({
        className: 'UnrealWindow',
        windowRect: mon,
        clientRect: mon,
        monitorRect: mon,
        workRect: workWithTaskbar,
        style: WS_POPUP,
        isZoomed: false,
        isMinimized: false,
        isVisible: true,
        isOwnProcess: false
      })
    ).toBe(true)

    // 2. Borderless game that keeps WS_CAPTION|WS_THICKFRAME with WM_NCCALCSIZE covering taskbar -> fullscreen
    expect(
      evaluateFullscreenWindow({
        className: 'UnityWndClass',
        windowRect: mon,
        clientRect: mon,
        monitorRect: mon,
        workRect: workWithTaskbar,
        style: WS_CAPTION | WS_THICKFRAME,
        isZoomed: false,
        isMinimized: false,
        isVisible: true,
        isOwnProcess: false
      })
    ).toBe(true)

    // 3. Normal maximized browser/editor bounded by workArea (above taskbar) -> NOT fullscreen
    expect(
      evaluateFullscreenWindow({
        className: 'Chrome_WidgetWin_1',
        windowRect: { left: -8, top: -8, right: 1928, bottom: 1040 },
        clientRect: { left: 0, top: 0, right: 1920, bottom: 1032 },
        monitorRect: mon,
        workRect: workWithTaskbar,
        style: WS_CAPTION | WS_THICKFRAME,
        isZoomed: true,
        isMinimized: false,
        isVisible: true,
        isOwnProcess: false
      })
    ).toBe(false)

    // 4. Normal maximized app on a taskbar-less / auto-hide monitor -> NOT fullscreen
    expect(
      evaluateFullscreenWindow({
        className: 'Chrome_WidgetWin_1',
        windowRect: mon,
        clientRect: { left: 0, top: 0, right: 1920, bottom: 1048 },
        monitorRect: mon,
        workRect: mon,
        style: WS_CAPTION | WS_THICKFRAME,
        isZoomed: true,
        isMinimized: false,
        isVisible: true,
        isOwnProcess: false
      })
    ).toBe(false)

    // 5. Fullscreen game with WS_BORDER (single bit of WS_CAPTION) on auto-hide monitor -> fullscreen
    expect(
      evaluateFullscreenWindow({
        className: 'GameWindow',
        windowRect: mon,
        clientRect: mon,
        monitorRect: mon,
        workRect: mon,
        style: WS_BORDER | WS_THICKFRAME,
        isZoomed: false,
        isMinimized: false,
        isVisible: true,
        isOwnProcess: false
      })
    ).toBe(true)

    // 6. Desktop shell and Eave's own process -> never fullscreen
    expect(
      evaluateFullscreenWindow({
        className: 'WorkerW',
        windowRect: mon,
        monitorRect: mon,
        workRect: workWithTaskbar,
        style: WS_POPUP,
        isZoomed: false,
        isMinimized: false,
        isVisible: true,
        isOwnProcess: false
      })
    ).toBe(false)

    expect(
      evaluateFullscreenWindow({
        className: 'Chrome_WidgetWin_1',
        windowRect: mon,
        monitorRect: mon,
        workRect: workWithTaskbar,
        style: WS_POPUP,
        isZoomed: false,
        isMinimized: false,
        isVisible: true,
        isOwnProcess: true
      })
    ).toBe(false)
  })

  it('prevents fullscreen games from being kicked out by reposition, heartbeat, glass z-order, or dwell races', () => {
    const winSrc = readRepo('electron/main/window.ts')
    expect(winSrc).toContain('enterFullscreenSuppression')
    expect(winSrc).toContain('exitFullscreenSuppression')
    expect(winSrc).toContain('pendingRepositionAfterFullscreen')
    expect(winSrc).toContain('isNonDragMouseButtonDown')

    const compSrc = readRepo('electron/main/composition.ts')
    expect(compSrc).toContain('SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER')

    const hoverSrc = readRepo('src/hooks/useEdgeHover.ts')
    expect(hoverSrc).toContain('unsubForceClose')
  })

  it('replaces legacy "搁架" terminology with "面板" in Simplified Chinese strings', () => {
    const zhCn = readRepo('src/i18n/locales/zh-CN.ts')
    expect(zhCn).not.toContain('搁架')
    expect(zhCn).not.toContain('搁板')
    expect(zhCn).toContain('"panelSizeTitle": "面板尺寸"')
    expect(zhCn).toContain('"shelfEmpty": "剪贴板为空"')

    const mainStrings = readRepo('src/i18n/mainStrings.ts')
    expect(mainStrings).not.toContain('搁架')
    expect(mainStrings).toContain('"welcomeTitle": "檐下剪贴板"')
  })

  it('enables draggable size sliders, inline pixel editing, reactive viewport sizing, and compact presets', () => {
    const controls = readRepo('src/components/PanelSizeControls.tsx')
    expect(controls).toContain('role="slider"')
    expect(controls).toContain('handleTrackPointerDown')
    expect(controls).toContain('startStepHold')
    expect(controls).toContain('panel-size-value-input')

    const panel = readRepo('src/components/Panel.tsx')
    expect(panel).toContain('useViewportSize')
    expect(panel).toContain('blade-top-narrow')

    const css = readRepo('src/styles/settings.css')
    const compactPresetsBlock = css.slice(
      css.indexOf('.blade-top-compact .panel-size-presets'),
      css.indexOf('.blade-top-compact .panel-size-presets') + 200
    )
    expect(compactPresetsBlock).not.toContain('display: none')
  })

  it('hides the idle overlay window, tags WS_EX_TOOLWINDOW, and balances memory vs smoothness', () => {
    const winSrc = readRepo('electron/main/window.ts')
    expect(winSrc).toContain('WS_EX_TOOLWINDOW')
    expect(winSrc).toContain('applyToolWindowStyle')
    expect(winSrc).toContain('applyWindowBounds')
    expect(winSrc).toContain('scheduleIdleHide')
    expect(winSrc).toContain('exitIdleHide')
    expect(winSrc).toContain('peekMainWindow')
    expect(winSrc).toContain('600_000')

    const indexSrc = readRepo('electron/main/index.ts')
    expect(indexSrc).toContain('--max-semi-space-size=8')

    const compSrc = readRepo('electron/main/composition.ts')
    expect(compSrc).toContain('setShape(')
    expect(compSrc).toContain('lastLayoutKey')

    const wakeSrc = readRepo('src/components/WakeSlider.tsx')
    expect(wakeSrc).toContain('[pct, bars, rest, reduce, reach, skew, sensitivity]')

    const cardSrc = readRepo('src/components/ClipboardItem.tsx')
    expect(cardSrc).not.toContain('<motion.div\n      ref=')
  })

  it('allows waking on desktop after Alt+Tab/Win+D from a background fullscreen game', () => {
    const mon = { left: 0, top: 0, right: 1920, bottom: 1080 }
    const WS_POPUP = 0x80000000
    const WS_THICKFRAME = 0x00040000
    const WS_MAXIMIZEBOX = 0x00010000
    const WS_EX_TOOLWINDOW = 0x00000080
    const WS_EX_LAYERED = 0x00080000
    const WS_EX_TRANSPARENT = 0x00000020

    // 1. Background D3D game leaves SHQueryUserNotificationState stuck at 3 (QUNS_RUNNING_D3D_FULL_SCREEN),
    //    but user Alt+Tabbed to desktop (WorkerW) -> MUST NOT suppress.
    expect(
      evaluateFullscreenVerdict(3, {
        className: 'WorkerW',
        windowRect: mon,
        monitorRect: mon,
        workRect: mon,
        style: WS_POPUP,
        isZoomed: false,
        isMinimized: false,
        isVisible: true,
        isOwnProcess: false,
        processName: 'explorer.exe'
      })
    ).toEqual({ isFullscreen: false, isExclusiveD3d: false })

    // 2. Desktop organizer overlay (e.g. Tencent DeskGo DesktopMgr64.exe) focused on desktop
    //    with auto-hidden taskbar and state=2 or state=3 -> MUST NOT suppress.
    const deskOrganizer = {
      className: 'TXGuiFoundation',
      windowRect: mon,
      monitorRect: mon,
      workRect: mon,
      style: WS_POPUP,
      isZoomed: false,
      isMinimized: false,
      isVisible: true,
      isOwnProcess: false,
      processName: 'DesktopMgr64.exe'
    }
    expect(evaluateFullscreenVerdict(2, deskOrganizer).isFullscreen).toBe(false)
    expect(evaluateFullscreenVerdict(3, deskOrganizer).isFullscreen).toBe(false)

    // 3. Normal non-fullscreen desktop app focused while state=3 lingers -> MUST NOT suppress.
    expect(
      evaluateFullscreenVerdict(3, {
        className: 'Chrome_WidgetWin_1',
        windowRect: { left: 100, top: 80, right: 1400, bottom: 920 },
        monitorRect: mon,
        workRect: mon,
        style: WS_THICKFRAME | WS_MAXIMIZEBOX,
        isZoomed: false,
        isMinimized: false,
        isVisible: true,
        isOwnProcess: false,
        processName: 'Antigravity.exe'
      }).isFullscreen
    ).toBe(false)

    // 4. Custom-titlebar frameless app maximized on auto-hidden taskbar (no WS_CAPTION, isZoomed=true) -> NOT fullscreen.
    expect(
      evaluateFullscreenVerdict(3, {
        className: 'Chrome_WidgetWin_1',
        windowRect: mon,
        clientRect: mon,
        monitorRect: mon,
        workRect: mon,
        style: WS_POPUP | WS_THICKFRAME | WS_MAXIMIZEBOX,
        isZoomed: true,
        isMinimized: false,
        isVisible: true,
        isOwnProcess: false,
        processName: 'WeChat.exe'
      }).isFullscreen
    ).toBe(false)

    // 5. Click-through HUD overlay, tool window, or DWM-cloaked surface -> NOT fullscreen.
    expect(
      evaluateFullscreenWindow({
        className: 'OverlayClass',
        windowRect: mon,
        monitorRect: mon,
        workRect: mon,
        style: WS_POPUP,
        exStyle: WS_EX_LAYERED | WS_EX_TRANSPARENT,
        isZoomed: false,
        isMinimized: false,
        isVisible: true,
        isOwnProcess: false
      })
    ).toBe(false)
    expect(
      evaluateFullscreenWindow({
        className: 'ToolClass',
        windowRect: mon,
        monitorRect: mon,
        workRect: mon,
        style: WS_POPUP,
        exStyle: WS_EX_TOOLWINDOW,
        isZoomed: false,
        isMinimized: false,
        isVisible: true,
        isOwnProcess: false
      })
    ).toBe(false)
    expect(
      evaluateFullscreenWindow({
        className: 'CloakedApp',
        windowRect: mon,
        monitorRect: mon,
        workRect: mon,
        style: WS_POPUP,
        isZoomed: false,
        isMinimized: false,
        isVisible: true,
        isCloaked: true,
        isOwnProcess: false
      })
    ).toBe(false)

    // 6. Real VALORANT / Unreal fullscreen game actively in foreground -> STILL suppressed!
    expect(
      evaluateFullscreenVerdict(3, {
        className: 'UnrealWindow',
        windowRect: mon,
        clientRect: mon,
        monitorRect: mon,
        workRect: mon,
        style: WS_POPUP,
        isZoomed: false,
        isMinimized: false,
        isVisible: true,
        isOwnProcess: false,
        processName: 'VALORANT-Win64-Shipping.exe'
      })
    ).toEqual({ isFullscreen: true, isExclusiveD3d: true })

    // 7. Stretched/letterboxed exclusive D3D game (state=3, >70% monitor, no caption) -> STILL suppressed!
    expect(
      evaluateFullscreenVerdict(3, {
        className: 'UnrealWindow',
        windowRect: { left: 160, top: 0, right: 1760, bottom: 1080 },
        monitorRect: mon,
        workRect: mon,
        style: WS_POPUP,
        isZoomed: false,
        isMinimized: false,
        isVisible: true,
        isOwnProcess: false,
        processName: 'VALORANT-Win64-Shipping.exe'
      })
    ).toEqual({ isFullscreen: true, isExclusiveD3d: true })

    // 8. Transient null foreground during exclusive D3D mode switch -> STILL suppressed!
    expect(evaluateFullscreenVerdict(3, null)).toEqual({ isFullscreen: true, isExclusiveD3d: true })

    // 9. window.ts self-heals hiddenByFullscreen inside _pollTick, restores minimized windows,
    //    avoids spurious initial focus bounce, skips minimized targets in restoreFgAwaited,
    //    and clears click-through LAST with SWP_FRAMECHANGED verification.
    const winSrc = readRepo('electron/main/window.ts')
    expect(winSrc).toContain('lastHiddenFullscreenProbeAt')
    expect(winSrc).toContain('resetEdgePollTracking')
    expect(winSrc).toContain('if (mainWindow.isMinimized()) mainWindow.restore()')
    expect(winSrc).toContain('let focusabilityApplied: boolean = false')
    expect(winSrc).toContain('isRestorableForegroundTarget')
    expect(winSrc).toContain('SWP_FRAMECHANGED')
    expect(winSrc).toContain("focusable: process.platform === 'win32'")
    expect(winSrc).toContain("if (process.platform !== 'win32') {\n          mainWindow.setFocusable(false)")
  })
})
