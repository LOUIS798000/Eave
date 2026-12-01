/**
 * App — root component.
 *
 * Wires up:
 *   - hydration (load items + settings on mount)
 *   - main->renderer event subscriptions (items/settings pushed from main)
 *   - theme application (accent + reduce-motion)
 *   - the edge-hover controller (open/close the blade)
 *   - the Panel itself
 */
import { useEffect, useRef } from 'react'
import { Panel } from './components/Panel'
import { useStore } from './store/appStore'
import { edge } from './lib/edge'
import { applyGlassStyle, applyReduceMotion, applyThemeMode } from './lib/theme'
import { warmAudioContext } from './lib/soundEffects'
import { useEdgeHover } from './hooks/useEdgeHover'
import { useRendererWatchdog } from './hooks/useRendererWatchdog'

export default function App() {
  const hydrate = useStore((s) => s.hydrate)
  const setItems = useStore((s) => s.setItems)
  const setSettings = useStore((s) => s.setSettings)
  const pushToast = useStore((s) => s.pushToast)
  const settings = useStore((s) => s.settings)
  const hydrated = useStore((s) => s.hydrated)
  const panelOpen = useStore((s) => s.open)
  // Balanced idle warmup: pre-warm ONLY the small bundled fonts at startup
  // and defer AudioContext warmup until the panel first opens (avoiding an
  // unnecessary WASAPI audio thread & handles while sitting silently in tray).
  const ENABLE_LIGHT_WARMUP = true
  const warmupDone = useRef(false)
  const audioWarmupDone = useRef(false)

  // Drive the edge open/close behavior.
  useEdgeHover()

  // Diagnostic runs only (?diag=1): records visibility, frame rate and timer
  // drift so a renderer that Chromium has throttled or occluded cannot look
  // like a main-process bug.
  useRendererWatchdog()

  useEffect(() => {
    if (!ENABLE_LIGHT_WARMUP || !hydrated || warmupDone.current) return
    warmupDone.current = true
    let cancelled = false
    let idleHandle: any = null
    let timeoutHandle: any = null

    const warm = () => {
      if (cancelled) return
      try {
        const doc = (globalThis as any)?.document
        const fonts = doc?.fonts
        if (fonts?.load) {
          void Promise.allSettled([
            fonts.load('400 12px "Plus Jakarta Sans"'),
            fonts.load('500 12px "Plus Jakarta Sans"'),
            fonts.load('600 12px "Plus Jakarta Sans"'),
            fonts.load('400 12px "JetBrains Mono"')
          ]).catch(() => {})
        }
      } catch { /* ignore */ }
    }

    try {
      const ric = (globalThis as any)?.requestIdleCallback
      if (typeof ric === 'function') {
        idleHandle = ric(() => warm(), { timeout: 2500 })
      } else {
        timeoutHandle = setTimeout(warm, 1200)
      }
    } catch {
      try { timeoutHandle = setTimeout(warm, 1200) } catch { /* ignore */ }
    }
    return () => {
      cancelled = true
      try {
        const cic = (globalThis as any)?.cancelIdleCallback
        if (idleHandle != null && typeof cic === 'function') cic(idleHandle)
      } catch { /* ignore */ }
      try {
        if (timeoutHandle != null) clearTimeout(timeoutHandle)
      } catch { /* ignore */ }
    }
  }, [hydrated])

  // Warm the Web Audio synthesizer lazily on first panel open when sound is enabled.
  useEffect(() => {
    if (!panelOpen || audioWarmupDone.current || settings.soundEffects === false) return
    audioWarmupDone.current = true
    try {
      warmAudioContext()
    } catch { /* ignore */ }
  }, [panelOpen, settings.soundEffects])

  // Hydrate once + subscribe to pushed updates.
  useEffect(() => {
    void hydrate()
    const offItems = edge.onItems((items, meta) => setItems(items, meta))
    const offSettings = edge.onSettings((next) => setSettings(next))
    const offToast = edge.onToast((t) => pushToast(t))
    const offToggle = edge.onToggle((forceOpen, options) => {
      const next = forceOpen !== undefined ? forceOpen : !useStore.getState().open
      if (!next) {
        const state = useStore.getState()
        // If the indicator style flyout is open, let its exit spring play first
        // before collapsing the main panel — same sequencing as useEdgeHover's
        // closePanel(). Without this, both animate simultaneously and it looks broken.
        if (state.styleFlyoutOpen) {
          state.setStyleFlyoutOpen(false)
          window.setTimeout(() => {
            const s = useStore.getState()
            if (s.previewItemId) {
              s.setPreviewItemId(null)
              edge.setInteractive(false)
              window.setTimeout(() => { useStore.getState().setOpen(false) }, 240)
            } else {
              s.setOpen(false)
              edge.setInteractive(false)
            }
          }, 300)
        } else if (state.previewItemId) {
          state.setPreviewItemId(null)
          edge.setInteractive(false)
          window.setTimeout(() => {
            useStore.getState().setOpen(false)
          }, 240)
        } else {
          state.setOpen(false)
          edge.setInteractive(false)
        }
      } else {
        useStore.getState().setOpen(next)
        edge.setInteractive(next)
        // Hotkey/tray open: grant keyboard focus so arrow keys, Enter, Shift+Enter,
        // Alt+1..9, Q, and Ctrl+F work immediately without touching the mouse.
        // Passive previews (e.g. popUpAndRetract) opt out via `{ focus: false }`
        // so they never steal OS foreground focus from active apps or games.
        if (options?.focus !== false) {
          try {
            void edge.focusWindow(true)?.catch?.(() => {})
          } catch { /* ignore */ }
        }
      }
    })
    const offOpenSettings = edge.onOpenSettings(() => {
      useStore.getState().setOpen(true)
      useStore.getState().setSettingsOpen(true)
      edge.setInteractive(true)
    })
    const offTutorialStep = edge.onTutorialStep((step) => {
      useStore.getState().setTutorialStep(step)
    })
    const offCopyFlare = edge.onCopyFlare(() => {
      if (useStore.getState().isInternalCopying) return
      useStore.getState().triggerCopyFlare()
    })
    const offQueueUpdated = edge.onQueueUpdated?.((ids) => {
      useStore.getState().setPasteQueue(ids)
    })
    return () => {
      offItems()
      offSettings()
      offToast()
      offToggle()
      offOpenSettings()
      offTutorialStep()
      offCopyFlare()
      offQueueUpdated?.()
    }
  }, [hydrate, setItems, setSettings, pushToast])

  // Apply theme & motion preferences whenever settings or OS scheme change.
  useEffect(() => {
    applyReduceMotion(settings.reduceMotion)
    const scale = settings.fontSizeScale ?? 1.0
    document.documentElement.style.setProperty('--font-scale', String(scale))
  }, [settings.reduceMotion, settings.fontSizeScale])

  useEffect(() => {
    applyGlassStyle(settings.glassStyle)
  }, [settings.glassStyle])

  useEffect(() => {
    const pref = settings.theme ?? 'system'
    applyThemeMode(pref)
    if (pref !== 'system' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = () => applyThemeMode('system')
    mq.addEventListener?.('change', onChange)
    return () => mq.removeEventListener?.('change', onChange)
  }, [settings.theme])

  if (!hydrated) {
    return <div className="root" />
  }

  return <Panel />
}
