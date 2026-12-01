import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

const testDirs = vi.hoisted(() => ({ root: '' }))

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => testDirs.root,
    getPath: () => testDirs.root
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s, 'utf8'),
    decryptString: (b: Buffer) => b.toString('utf8')
  },
  nativeImage: {
    createFromPath: () => ({ isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }) })
  },
  screen: {
    getAllDisplays: () => [],
    getPrimaryDisplay: () => ({ id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }),
    getDisplayMatching: () => ({ id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1080 }, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 })
  },
  powerMonitor: {
    isOnBatteryPower: () => false
  },
  BrowserWindow: {
    getAllWindows: () => []
  }
}))

vi.mock('../electron/store/paths', () => ({
  PATHS: {
    indexFile: () => join(testDirs.root, 'items.json'),
    settingsFile: () => join(testDirs.root, 'settings.json'),
    imagesDir: () => join(testDirs.root, 'images'),
    payloadsDir: () => join(testDirs.root, 'payloads'),
    tempDir: () => join(testDirs.root, 'temp'),
    icon: () => join(testDirs.root, 'icon.ico')
  }
}))

import { resolveFileKind, resolveFileKindByExt, extOf } from '../shared/fileKind'
import { convertBgraToRgbaInto } from '../electron/main/backdrop'
import { computeLiveLiquidNextDelay } from '../electron/main/window'
import { ItemStore } from '../electron/store/ItemStore'
import { releaseLiquidScratchCache } from '../src/lib/liquidRefract'
import { trimThumbnailCache, thumbnailCacheSize } from '../electron/main/thumbnailCache'
import { trimGlyphCache } from '../src/lib/emoji/glyphCache'

const REPO = resolve(__dirname, '..')
const readRepo = (rel: string) => readFileSync(join(REPO, rel), 'utf8')

describe('Performance & footprint optimizations', () => {
  beforeEach(() => {
    testDirs.root = mkdtempSync(join(tmpdir(), 'eave-perf-'))
    mkdirSync(join(testDirs.root, 'images'), { recursive: true })
    mkdirSync(join(testDirs.root, 'payloads'), { recursive: true })
    mkdirSync(join(testDirs.root, 'temp'), { recursive: true })
  })

  afterEach(() => {
    try { rmSync(testDirs.root, { recursive: true, force: true }) } catch { /* ignore */ }
  })

  it('decouples shared fileKind classification so Electron main never pulls renderer i18n/store', () => {
    expect(extOf('C:\\Docs\\Report.PDF')).toBe('pdf')
    expect(resolveFileKind('C:\\Docs\\Report.PDF')).toBe('pdf')
    expect(resolveFileKind('C:\\Folder', true)).toBe('folder')
    expect(resolveFileKind('C:\\Code\\app.tsx')).toBe('code')
    expect(resolveFileKind('C:\\Media\\clip.mp4')).toBe('video')
    expect(resolveFileKindByExt('PNG')).toBe('image')
    expect(resolveFileKindByExt('unknownext')).toBe('file')

    const dragSrc = readRepo('electron/main/drag.ts')
    expect(dragSrc).toContain('../../shared/fileKind')
    expect(dragSrc).not.toContain('../../src/lib/fileType')

    const fileSvgSrc = readRepo('electron/main/fileSvg.ts')
    expect(fileSvgSrc).toContain('../../shared/fileKind')
    expect(fileSvgSrc).not.toContain('../../src/lib/fileType')

    // Verify no stale renderer locale chunks are emitted under out/main/chunks after build
    expect(existsSync(join(REPO, 'out/main/chunks'))).toBe(false)
  })

  it('converts BGRA buffers to opaque RGBA accurately via 32-bit word fast path and unaligned fallback', () => {
    // Aligned buffer (byteOffset % 4 === 0)
    const src = Buffer.from([
      10, 20, 30, 0,     // pixel 0: B=10, G=20, R=30, A=0 -> RGBA(30,20,10,255)
      255, 128, 64, 12   // pixel 1: B=255, G=128, R=64, A=12 -> RGBA(64,128,255,255)
    ])
    const dst = new Uint8Array(8)
    convertBgraToRgbaInto(src, dst)
    expect(Array.from(dst)).toEqual([30, 20, 10, 255, 64, 128, 255, 255])

    // Unaligned slice fallback
    const padded = new Uint8Array(10)
    padded.set(src, 1)
    const unalignedSrc = padded.subarray(1, 9)
    const unalignedDst = new Uint8Array(8)
    convertBgraToRgbaInto(unalignedSrc, unalignedDst)
    expect(Array.from(unalignedDst)).toEqual([30, 20, 10, 255, 64, 128, 255, 255])
  })

  it('adapts live Liquid Glass cadence: 30 FPS on motion, smoothly backing off on stationary desktops', () => {
    // Active motion stays at 33ms (~30 FPS)
    expect(computeLiveLiquidNextDelay(4, 0)).toBe(33)
    expect(computeLiveLiquidNextDelay(8, 5)).toBe(33)
    // Slow capture backs off gracefully even during motion
    expect(computeLiveLiquidNextDelay(20, 0)).toBe(53)
    expect(computeLiveLiquidNextDelay(50, 0)).toBe(66)
    // Stationary desktop steps down 33ms -> 80ms -> 160ms
    expect(computeLiveLiquidNextDelay(4, 6)).toBe(80)
    expect(computeLiveLiquidNextDelay(4, 14)).toBe(80)
    expect(computeLiveLiquidNextDelay(4, 15)).toBe(160)
    expect(computeLiveLiquidNextDelay(4, 30)).toBe(160)
  })

  it('maintains O(1) knownFilePaths index across mutations and trims idle caches safely', () => {
    const store = new ItemStore()
    const pathA = join(testDirs.root, 'alpha.png')
    const pathB = join(testDirs.root, 'beta.pdf')
    store.add({ kind: 'files', paths: [pathA, pathB] }, 50)
    expect(store.isKnownFilePath(pathA)).toBe(true)
    expect(store.isKnownFilePath(pathB)).toBe(true)
    expect(store.isKnownFilePath(join(testDirs.root, 'untracked.png'))).toBe(false)

    // Delete invalidates index so removed files are no longer allowlisted
    const id = store.list()[0].id
    store.delete(id)
    expect(store.isKnownFilePath(pathA)).toBe(false)
    expect(store.isKnownFilePath(pathB)).toBe(false)

    // Idle cache trim hooks are safe to call on empty or populated caches
    expect(() => store.trimIdleCaches(16)).not.toThrow()
    expect(() => trimThumbnailCache(24)).not.toThrow()
    expect(thumbnailCacheSize()).toBe(0)
    expect(() => releaseLiquidScratchCache()).not.toThrow()
    expect(() => trimGlyphCache(200)).not.toThrow()
  })

  it('keeps renderer code-splitting, atomic selectors, idle cache release, and woff2-only fonts intact', () => {
    const panel = readRepo('src/components/Panel.tsx')
    expect(panel).toContain("lazy(() => import('./Settings')")
    expect(panel).toContain("lazy(() => import('./EmojiPicker')")
    expect(panel).toContain("lazy(() => import('./PreviewFlyout')")
    expect(panel).toContain("lazy(() => import('./IndicatorStyleFlyout')")
    expect(panel).toContain("lazy(() => import('./LanguageFlyout')")
    expect(panel).toContain('PreviewFlyoutGate')
    expect(panel).toContain('releaseLiquidScratchCache')
    expect(panel).toContain('trimGlyphCache')

    const card = readRepo('src/components/ClipboardItem.tsx')
    expect(card).toContain('useStore((s) => s.previewItemId === item.id)')
    expect(card).not.toContain('useStore((s) => s.previewItemId) === item.id')
    expect(card).toContain("lazy(() => import('./CodeBlock'))")

    const preview = readRepo('src/components/PreviewFlyout.tsx')
    expect(preview).toContain("lazy(() => import('./CodeBlock'))")
    expect(preview).not.toContain('const items = useStore((s) => s.items)')

    const mainTsx = readRepo('src/main.tsx')
    expect(mainTsx).toContain("import './styles/fonts.css'")
    expect(mainTsx).not.toContain('@fontsource/plus-jakarta-sans/400.css')
    expect(mainTsx).not.toContain("import './styles/settings.css'")
    expect(mainTsx).not.toContain("import './styles/emoji.css'")

    expect(readRepo('src/components/Settings.tsx')).toContain("import '../styles/settings.css'")
    expect(readRepo('src/components/EmojiPicker.tsx')).toContain("import '../styles/emoji.css'")
    expect(panel).toContain('lastLiquidPaintRef')
    expect(readRepo('src/components/ItemList.tsx')).toContain('pinnedEverExpandedRef')

    const pkg = readRepo('package.json')
    expect(pkg).toContain('!**/node_modules/react/**')
    expect(pkg).toContain('!**/node_modules/zustand/**')

    const stateTs = readRepo('electron/main/state.ts')
    expect(stateTs).toContain('new ClipboardWatcher(1500, 220)')

    const fullscreen = readRepo('electron/main/fullscreen.ts')
    expect(fullscreen).toContain('cachedClassLookup')
    expect(fullscreen).toContain('monitorInfoBuf')

    const win = readRepo('electron/main/window.ts')
    expect(win).toContain('IDLE_CACHE_RELEASE_MS')
    expect(win).toContain('computeLiveLiquidNextDelay')
    expect(win).toContain('if (!hiddenByFullscreen && (hiddenByIdle || hiddenByUser || !mainWindow.isVisible()))')
  })
})
