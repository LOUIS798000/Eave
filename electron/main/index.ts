/**
 * Electron main process entry point.
 *
 * Lifecycle:
 *   1. Single-instance lock (only one Eave may run).
 *   2. App 'ready' -> ensure dirs, create the edge window + tray, register the
 *      image protocol + IPC handlers, start the clipboard watcher.
 *   3. On 'window-all-closed' we DON'T quit (the panel is hidden, not closed).
 *   4. Quit from the tray menu tears everything down cleanly.
 */
import { app, BrowserWindow, globalShortcut, protocol, session } from 'electron'
import { psHost } from './powershell'
import { APP_CONFIG, runtime } from './config'
import { ensureDirs, PATHS } from '../store/paths'
import { createWindow, setInteractive, setVisible, startCursorPoll, stopCursorPoll, stopHeartbeat, setHotZoneWidth, registerTaskbarCreatedListener, refreshBackdropNow, applyFrostMode, captureExternalForeground, revealForManualToggle } from './window'
import { createTray, registerIncognitoApplier, refreshTray } from './tray'
import { registerIpc, registerSendListeners, pasteNextFromQueue } from './ipc'
import { reconcileLaunchAtLoginOnStartup } from './loginItems'
import { isStoreBuild, shouldStartHidden } from './config'
import { initState, getWatcher, loadSettings, saveSettings, pushState, stopStateTimers, getStore } from './state'
import { createOnboardingWindow } from './onboardingWindow'
import { startFullscreenMonitor, stopFullscreenMonitor, triggerFullscreenCheck, fullscreenDiagnostics } from './fullscreen'
import { flushStagedTempRegistry } from './stagedTemp'
import { installStallWatch, diag, diagEnabled } from './diag'
import { extname, join, normalize } from 'node:path'
import { existsSync, createReadStream } from 'node:fs'
import { createHash } from 'node:crypto'
import { resolveStoredImage, resolveEmojiAsset, resolveIconAsset, emojiAssetDir } from './imageProtocol'
import { getThumbnailPayloadScheduled, thumbnailCacheControl } from './thumbnailCache'

// Eave renders a small, mostly static transparent panel. Chromium's GPU
// process costs substantially more memory (~150–250 MB) than the iGPU compositing
// savings are worth for such a simple UI. Software compositing keeps the process
// count and RAM footprint minimal without meaningfully affecting visual quality.
// Electron requires this call before the ready event.
//
// EAVE_GPU=1 keeps the GPU compositor instead. It is a diagnostic escape
// hatch for displays where software compositing makes text look soft after the
// settings shelf is scrolled (the symptom disappears again at scroll offset 0).
if (process.env.EAVE_GPU !== '1') app.disableHardwareAcceleration()

// Restrict the renderer to a single webContents and forbid remote module usage.
app.enableSandbox()

// Keep V8's heap bounded without starving a renderer that is loading an
// existing clipboard history. The semi-space cap matters more than the
// old-space cap at idle: Chromium otherwise reserves a large young
// generation per isolate even though this UI allocates very little.
// This deliberately does not restore --optimize-for-size: that flag made
// collections more aggressive and caused visible animation hitches.
app.commandLine.appendSwitch('js-flags', '--max-old-space-size=256 --max-semi-space-size=8 --expose-gc')

// Audio is used for the short copy/paste cues. Running the audio service
// inside the browser process removes a whole Chromium utility process
// (~10 MB private working set) without changing playback. Keep Electron's
// own default feature disables in the same list so appending this switch
// does not accidentally re-enable them.
app.commandLine.appendSwitch(
  'disable-features',
  'AudioServiceOutOfProcess,SpareRendererForSitePerProcess,WinDelaySpellcheckServiceInit,WinRetrieveSuggestionsOnlyOnDemand,MediaRouter,AutofillServerCommunication,OptimizationGuideModelDownloading,Translate,BackForwardCache'
)

// The network service is its own ~13 MB utility process. This app only loads
// its own `edgelocal://` protocol and never touches the public internet from a
// renderer, so hosting the service inside the browser process removes a whole
// process with no change in behaviour.
app.commandLine.appendSwitch('enable-features', 'NetworkServiceInProcess2')

// ---- single instance -------------------------------------------------------
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    // If a second copy launches, reveal the existing panel without bypassing
    // WS_EX_NOACTIVATE / foreground tracking with a bare win.focus() call.
    captureExternalForeground()
    setVisible(true)
    pushState.togglePanel(true)
  })
  app.on('browser-window-blur', () => {
    triggerFullscreenCheck()
  })
}

// ---- before ready: register privileged protocol ----------------------------
// Must happen before app is ready so we can declare it as privileged (bypass
// CSP for image loads).
protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_CONFIG.imageProtocol,
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true }
  }
])

// ---- app lifecycle ---------------------------------------------------------
app.on('before-quit', () => {
  runtime.quitting = true
  stopCursorPoll()
  stopHeartbeat()
  stopStateTimers()
  stopFullscreenMonitor()
  getWatcher().stop()
  try {
    getStore().persistSync()
  } catch { /* ignore */ }
  try {
    flushStagedTempRegistry()
  } catch { /* ignore */ }
  try {
    psHost.dispose()
  } catch { /* ignore */ }
  try {
    globalShortcut.unregisterAll()
  } catch { /* ignore */ }
})

app.whenReady().then(() => {
  // GitHub NSIS needs an explicit AUMID. Store packages already have one from
  // the AppX identity; overriding it breaks toasts and taskbar grouping.
  if (!isStoreBuild()) {
    app.setAppUserModelId('com.eave.app')
  }

  ensureDirs()
  // NOTE: temp cleanup is intentionally NOT a blind wipe anymore. Staged drag
  // and paste artifacts are lifecycle-managed (see stagedTemp.ts) and are
  // reconciled against living history inside initState().

  // Lock the renderer session down: block all permission requests by default.
  const ses = session.defaultSession
  ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false))

  // Register the image protocol: edgelocal://<imageId> -> the staged image file.
  registerImageProtocol()

  createWindow()
  // Diagnostic builds (EAVE_DIAG): record main-thread stalls, which are
  // invisible to every other signal but delay the whole open path.
  installStallWatch()
  if (diagEnabled) {
    // Exercise the fullscreen probe's native struct path once at startup so a
    // bad ABI shows up as a failed launch rather than a silent false positive.
    const fs = fullscreenDiagnostics()
    diag('fullscreen', `state=${fs.state} fg=${fs.fg || '?'} fullscreenWindow=${fs.fullscreenWindow ? 1 : 0}`)
  }
  // Live acrylic layer, if the user left it on last session.
  applyFrostMode()
  startCursorPoll()
  startFullscreenMonitor()
  createTray()
  registerTaskbarCreatedListener(refreshTray)

  // Register global shortcut to toggle panel
  registerGlobalHotkey()
  registerIpc()
  registerSendListeners()
  initState()

  // Reflect settings immediately.
  let settings = loadSettings()
  const hiddenLaunch = shouldStartHidden()
  if (hiddenLaunch) {
    console.log('[Main] Login launch detected (--hidden / wasOpenedAtLogin) — starting silently in tray')
  }
  if (!settings.tutorialCompleted && !hiddenLaunch) {
    // When onboarding is active (initial launch or reset tutorial), reset language to system default so onboarding always begins in System Default
    if (settings.language !== 'system') {
      settings = saveSettings({ language: 'system' })
    }
    setTimeout(() => {
      createOnboardingWindow()
    }, 2000)
  }
  setHotZoneWidth(settings.hotZoneWidth || 3)

  void reconcileLaunchAtLoginOnStartup().then((reconciled) => {
    pushState.settings(reconciled)
  }).catch((err) => {
    console.error('[Main] Failed to reconcile launch-at-login with Windows:', err)
  })
  registerIncognitoApplier((v) => getWatcher().setPaused(v))
  getWatcher().setPaused(settings.incognito)
  pushState.settings(settings)

  // Keep the tray checkmarks in sync after settings change from the UI.
  // (Tray menu is rebuilt on each open, so no extra wiring is needed here.)
})

app.on('window-all-closed', () => {
  // Never quit automatically when panel hides/closes; lifecycle is managed by tray.
})

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow()
})

// ---- image protocol handler ------------------------------------------------
function registerImageProtocol(): void {
  protocol.handle(APP_CONFIG.imageProtocol, async (request) => {
    try {
      if (request.url.startsWith(`${APP_CONFIG.imageProtocol}://emoji/`)) {
        const fileName = decodeURIComponent(request.url.slice(`${APP_CONFIG.imageProtocol}://emoji/`.length).split('?')[0] ?? '')
        const dir = emojiAssetDir({
          packaged: app.isPackaged,
          resourcesPath: process.resourcesPath,
          appPath: app.getAppPath(),
          cwd: process.cwd()
        })
        const filePath = resolveEmojiAsset(dir, fileName)
        if (!filePath) return new Response('Not found', { status: 404 })
        const stream = createReadStream(filePath)
        const body = new Response(stream as unknown as ReadableStream<Uint8Array>).body
        return new Response(body, {
          status: 200,
          headers: new Headers({
            'Content-Type': 'image/png',
            'Cache-Control': 'public, max-age=31536000, immutable'
          })
        })
      }

      // File-kind folder icons (static PNG set, same immutable-cache shape
      // as emoji). Must sit before the generic imageId fallback below.
      if (request.url.startsWith(`${APP_CONFIG.imageProtocol}://icon/`)) {
        const fileName = decodeURIComponent(request.url.slice(`${APP_CONFIG.imageProtocol}://icon/`.length).split('?')[0] ?? '')
        // Same location pattern as PATHS.icon: works in dev (project root)
        // and packaged (inside asar, readable via fs).
        const filePath = resolveIconAsset(join(app.getAppPath(), 'resources', 'file-icons'), fileName)
        if (!filePath) return new Response('Not found', { status: 404 })
        const stream = createReadStream(filePath)
        const body = new Response(stream as unknown as ReadableStream<Uint8Array>).body
        return new Response(body, {
          status: 200,
          headers: new Headers({
            'Content-Type': 'image/png',
            'Cache-Control': 'public, max-age=31536000, immutable'
          })
        })
      }

      // List cards request bounded raster thumbnails.  Do not hand an original
      // multi-megapixel file to Chromium merely to paint a 50–240px card.
      if (request.url.startsWith(`${APP_CONFIG.imageProtocol}://thumb/`)) {
        const rawTarget = request.url.slice(`${APP_CONFIG.imageProtocol}://thumb/`.length)
        const isFileThumb = rawTarget.startsWith('file/')
        const filePath = isFileThumb
          ? normalize(decodeURIComponent(rawTarget.slice('file/'.length)))
          : resolveStoredImage(PATHS.imagesDir(), rawTarget)?.filePath

        if (isFileThumb && (!filePath || !getStore().isKnownFilePath(filePath))) {
          return new Response('Forbidden', { status: 403 })
        }
        if (!filePath || !existsSync(filePath)) return new Response('Not found', { status: 404 })
        return await createThumbnailResponse(filePath, !isFileThumb, request)
      }

      // Support streaming full-resolution local image files: edgelocal://file/<encodedPath>
      if (request.url.startsWith(`${APP_CONFIG.imageProtocol}://file/`)) {
        const rawPath = request.url.slice(`${APP_CONFIG.imageProtocol}://file/`.length)
        const filePath = normalize(decodeURIComponent(rawPath))
        if (!getStore().isKnownFilePath(filePath)) {
          return new Response('Forbidden', { status: 403 })
        }
        if (existsSync(filePath)) {
          const ext = extname(filePath).toLowerCase()
          let contentType = 'image/png'
          if (ext === '.jpg' || ext === '.jpeg') contentType = 'image/jpeg'
          else if (ext === '.gif') contentType = 'image/gif'
          else if (ext === '.webp') contentType = 'image/webp'
          else if (ext === '.svg') contentType = 'image/svg+xml'
          else if (ext === '.bmp') contentType = 'image/bmp'
          else if (ext === '.avif') contentType = 'image/avif'

          const stream = createReadStream(filePath)
          const body = new Response(stream as unknown as ReadableStream<Uint8Array>).body
          return new Response(body, {
            status: 200,
            headers: new Headers({
              'Content-Type': contentType,
              'Cache-Control': 'max-age=3600'
            })
          })
        }
        return new Response('Not found', { status: 404 })
      }

      const imageId = new URL(request.url).hostname
      if (!/^[a-z0-9-]+$/i.test(imageId)) {
        return new Response('Forbidden', { status: 403 })
      }

      const storedImage = resolveStoredImage(PATHS.imagesDir(), imageId)
      if (!storedImage) {
        return new Response('Not found', { status: 404 })
      }

      const stream = createReadStream(storedImage.filePath)
      const body = new Response(stream as unknown as ReadableStream<Uint8Array>).body
      const headers = new Headers({
        'Content-Type': storedImage.contentType,
        'Cache-Control': 'no-cache',
        'ETag': `"${createHash('sha256').update(storedImage.filePath).digest('hex')}"`
      })
      return new Response(body, { status: 200, headers })
    } catch {
      return new Response('Error', { status: 500 })
    }
  })
}

/**
 * Serve a bounded thumbnail with proper HTTP caching: long immutable freshness
 * for content-addressed captures, short freshness + ETag/304 for external
 * files. Payloads come from the LRU thumbnail engine so repeated requests do
 * zero decode work in the main process; misses decode via its motion-aware
 * queue so they never land inside a panel transition.
 */
async function createThumbnailResponse(filePath: string, isStoredCapture: boolean, request?: Request): Promise<Response> {
  const ext = extname(filePath).toLowerCase()
  // SVG files are vector XML documents; stream them directly with correct MIME type
  // rather than failing inside nativeImage.createFromPath (which only supports raster bitmaps).
  if (ext === '.svg') {
    const stream = createReadStream(filePath)
    const body = new Response(stream as unknown as ReadableStream<Uint8Array>).body
    return new Response(body, {
      status: 200,
      headers: new Headers({
        'Content-Type': 'image/svg+xml',
        'Cache-Control': 'no-cache'
      })
    })
  }

  const payload = await getThumbnailPayloadScheduled(filePath)
  if (!payload) return new Response('Unsupported image', { status: 415 })

  const headers = new Headers({
    'Content-Type': payload.contentType,
    'Cache-Control': thumbnailCacheControl(isStoredCapture),
    'ETag': payload.etag
  })

  const inm = request?.headers.get('if-none-match')
  if (inm && inm === payload.etag) {
    return new Response(null, { status: 304, headers })
  }

  return new Response(new Uint8Array(payload.body), { status: 200, headers })
}

// Silence unused import in environments where setVisible isn't referenced
// after the refactor (kept for second-instance wiring above).
void setInteractive

let _lastHotkeyToggleTime = 0
let _registeredToggleHotkey: string | null = null
let _queueHotkeyRegistered = false
let _queueHotkeyDesired = false
let _hotkeysPaused = false
const QUEUE_PASTE_HOTKEY = 'Alt+V'

function normalizeHotkey(hk: string | null | undefined): string {
  return (hk ?? '').replace(/\s+/g, '').toLowerCase()
}

export function syncQueueHotkey(active: boolean): void {
  _queueHotkeyDesired = active
  try {
    if (active) {
      if (_hotkeysPaused || _queueHotkeyRegistered) return
      // Never steal the user's primary toggle hotkey if they bound it to Alt+V
      if (normalizeHotkey(_registeredToggleHotkey) === normalizeHotkey(QUEUE_PASTE_HOTKEY)) {
        return
      }
      const ok = globalShortcut.register(QUEUE_PASTE_HOTKEY, () => {
        if (runtime.quitting) return
        void pasteNextFromQueue()
      })
      _queueHotkeyRegistered = ok
    } else if (_queueHotkeyRegistered) {
      try { globalShortcut.unregister(QUEUE_PASTE_HOTKEY) } catch { /* ignore */ }
      _queueHotkeyRegistered = false
    }
  } catch (err) {
    console.warn('[Main] Failed to sync queue hotkey:', err)
  }
}

export function setGlobalHotkeysPaused(paused: boolean): void {
  _hotkeysPaused = paused
  if (paused) {
    try {
      if (_registeredToggleHotkey) {
        try { globalShortcut.unregister(_registeredToggleHotkey) } catch { /* ignore */ }
        _registeredToggleHotkey = null
      }
      if (_queueHotkeyRegistered) {
        try { globalShortcut.unregister(QUEUE_PASTE_HOTKEY) } catch { /* ignore */ }
        _queueHotkeyRegistered = false
      }
    } catch { /* ignore */ }
  } else {
    registerGlobalHotkey()
    if (_queueHotkeyDesired) {
      syncQueueHotkey(true)
    }
  }
}

export function registerGlobalHotkey(targetHotkey?: string): boolean {
  try {
    if (_registeredToggleHotkey) {
      try { globalShortcut.unregister(_registeredToggleHotkey) } catch { /* ignore */ }
      _registeredToggleHotkey = null
    }
    if (_hotkeysPaused) return false
    const settings = loadSettings()
    const hotkey = targetHotkey || settings.toggleHotkey || 'Alt+C'

    // If the user explicitly assigns the toggle shortcut to Alt+V, release the
    // queue shortcut first so registration succeeds cleanly.
    if (_queueHotkeyRegistered && normalizeHotkey(hotkey) === normalizeHotkey(QUEUE_PASTE_HOTKEY)) {
      try { globalShortcut.unregister(QUEUE_PASTE_HOTKEY) } catch { /* ignore */ }
      _queueHotkeyRegistered = false
    }

    const fireToggle = () => {
      if (runtime.quitting) return
      const now = Date.now()
      if (now - _lastHotkeyToggleTime < 500) return
      _lastHotkeyToggleTime = now
      // Capture external foreground BEFORE opening so keyboard navigation can
      // focus the shelf safely and still restore focus to the user's app on paste.
      try { captureExternalForeground() } catch { /* ignore */ }
      // If Eave was hidden by fullscreen protection, allow explicit hotkey summon.
      revealForManualToggle()
      // Snapshot the desktop before the blade paints, so a hotkey open also
      // shows the window the user is actually looking at.
      refreshBackdropNow()
      pushState.togglePanel()
    }

    const success = globalShortcut.register(hotkey, fireToggle)
    if (success) {
      _registeredToggleHotkey = hotkey
      if (_queueHotkeyDesired && !_queueHotkeyRegistered) {
        syncQueueHotkey(true)
      }
      return true
    }

    if (hotkey !== 'Alt+C') {
      console.warn(`[Main] Failed to register global shortcut ${hotkey}, falling back to Alt+C`)
      if (globalShortcut.register('Alt+C', fireToggle)) {
        _registeredToggleHotkey = 'Alt+C'
      }
      return false
    }
    return false
  } catch (err) {
    console.error('[Main] Failed to register global shortcut:', err)
    return false
  }
}

