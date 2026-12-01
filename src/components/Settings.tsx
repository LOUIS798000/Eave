import { useEffect, useState, useRef, useLayoutEffect } from 'react'
import '../styles/settings.css'
import { motion, AnimatePresence } from 'framer-motion'
import { useStore } from '../store/appStore'
import type { DisplayInfo, GlassStyle } from '../../shared/types'
import {
  normalizeHoverOpenDelay,
  normalizeLiquidGlassParams,
  HOVER_OPEN_DELAY_MIN,
  HOVER_OPEN_DELAY_MAX,
  HOVER_OPEN_DELAY_STEP,
  type LiquidGlassParams
} from '../../shared/types'
import {
  LogoIndicatorIcon,
  TickIndicatorIcon,
  CopyIndicatorIcon,
  SparkleIndicatorIcon
} from './CopyIndicatorCurve'
import { ChevronRightIcon, CloseIcon, LogOutIcon } from './icons'
import { HotkeyRecorder } from './HotkeyRecorder'
import { WakeSlider } from './WakeSlider'
import { PanelSizeControls } from './PanelSizeControls'
import { LiquidGlassControls } from './LiquidGlassControls'
import { useViewportSize } from '../hooks/useViewportSize'
import {
  PANEL_HEIGHT_MIN,
  PANEL_WIDTH_DEFAULT,
  PANEL_WIDTH_MAX,
  PANEL_WIDTH_MIN,
  TOP_HEIGHT_DEFAULT,
  TOP_HEIGHT_MAX,
  TOP_HEIGHT_MIN,
  TOP_WIDTH_MAX,
  TOP_WIDTH_MIN,
  resolvePanelHeight,
  resolvePanelWidth,
  resolveTopPanelHeight,
  resolveTopPanelWidth
} from '../../shared/panelSize'
import { playDialTickSound, playToggleSound, playButtonClickSound } from '../lib/soundEffects'
import { useTranslation } from '../i18n'
import '../styles/settings.css'

type SettingsTab = 'behaviour' | 'position' | 'appearance'

export function Settings({
  inlineIndicatorStyle,
  isHorizontal: propIsHorizontal
}: {
  inlineIndicatorStyle?: boolean
  isHorizontal?: boolean
}) {
  const { t, language, languages } = useTranslation()
  const settings = useStore((s) => s.settings)
  const glassStyle: GlassStyle = settings.glassStyle === 'frosted' ? 'frosted' : 'liquid'
  const frostIntensity = settings.frostIntensity ?? 1
  const liquidGlassParams = normalizeLiquidGlassParams(settings.liquidGlass)
  const glassLive = settings.frostLive ?? true
  const isHorizontal = propIsHorizontal ?? (settings.stickPosition === 'top')

  // ── Window size model ───────────────────────────────────────────────────
  const viewport = useViewportSize(800, 900)
  const viewportWindowH = viewport.height
  const screenAvailW = viewport.availWidth
  const screenAvailH = viewport.availHeight
  const verticalHeightMax = Math.max(PANEL_HEIGHT_MIN, viewportWindowH - 24)
  const topWidthMax = Math.min(TOP_WIDTH_MAX, Math.max(TOP_WIDTH_MIN, screenAvailW - 60))
  const topWidthMin = Math.min(TOP_WIDTH_MIN, topWidthMax)
  const topHeightMax = Math.min(TOP_HEIGHT_MAX, Math.max(TOP_HEIGHT_MIN, screenAvailH - 220))
  const panelSizeWidth = isHorizontal
    ? resolveTopPanelWidth(settings, topWidthMax)
    : resolvePanelWidth(settings)
  const panelSizeHeight = isHorizontal
    ? resolveTopPanelHeight(settings)
    : resolvePanelHeight(settings, viewportWindowH)

  const panelSizePresets = isHorizontal
    ? [
        { label: t('appearance.small') || 'Small', width: 600, height: 140 },
        { label: t('position.medium') || 'Medium', width: 900, height: TOP_HEIGHT_DEFAULT },
        { label: t('appearance.large') || 'Large', width: Math.min(1200, topWidthMax), height: Math.min(260, topHeightMax) }
      ]
    : [
        { label: t('appearance.small') || 'Small', width: PANEL_WIDTH_MIN, height: 380 },
        { label: t('position.medium') || 'Medium', width: PANEL_WIDTH_DEFAULT, height: 520 },
        { label: t('appearance.large') || 'Large', width: 360, height: 680 }
      ]

  const patch = useStore((s) => s.patchSettings)
  const pushToast = useStore((s) => s.pushToast)
  const styleFlyoutOpen = useStore((s) => s.styleFlyoutOpen)
  const setStyleFlyoutOpen = useStore((s) => s.setStyleFlyoutOpen)
  const languageFlyoutOpen = useStore((s) => s.languageFlyoutOpen)
  const setLanguageFlyoutOpen = useStore((s) => s.setLanguageFlyoutOpen)
  const setSliderActive = useStore((s) => s.setSliderActive)
  const edgeTransition = useStore((s) => s.edgeTransition)
  const startEdgeTransition = useStore((s) => s.startEdgeTransition)

  const TABS: { id: SettingsTab; label: string }[] = [
    { id: 'behaviour', label: t('tabs.behaviour') },
    { id: 'position', label: t('tabs.position') },
    { id: 'appearance', label: t('tabs.appearance') }
  ]

  const getLangLabel = (l: { code: string; name: string; nativeName: string }) =>
    l.code === 'system' || l.nativeName.includes('(') ? l.nativeName : `${l.nativeName} (${l.name})`
  const selectedLang = languages.find((l) => l.code === (language || 'system')) || languages[0]

  const lastTickVal = useRef<number>(settings.verticalOffset ?? 0.5)
  const horizontalTab = useStore((s) => s.settingsTab)
  const shelfTrackRef = useRef<HTMLDivElement>(null)
  const horizontalTabScrollPositions = useRef<Record<SettingsTab, number>>({
    behaviour: 0,
    position: 0,
    appearance: 0
  })
  const isSwitchingTabRef = useRef(false)

  // Reset horizontal tab to 'behaviour' and scroll positions to 0 on mount,
  // but preserve 'position' if already on it or actively transitioning edges.
  useEffect(() => {
    if (isHorizontal) {
      const currentTab = useStore.getState().settingsTab
      const isTransitioning = !!useStore.getState().edgeTransition?.active
      if (currentTab !== 'position' && !isTransitioning) {
        useStore.getState().setSettingsTab('behaviour')
      }
      horizontalTabScrollPositions.current = {
        behaviour: 0,
        position: 0,
        appearance: 0
      }
    }
  }, [isHorizontal])

  // Restore target section's independent horizontal scroll position when tab changes
  useLayoutEffect(() => {
    if (!isHorizontal) return
    isSwitchingTabRef.current = true
    if (shelfTrackRef.current) {
      const targetPos = horizontalTabScrollPositions.current[horizontalTab] ?? 0
      shelfTrackRef.current.scrollLeft = targetPos
    }
    const id = requestAnimationFrame(() => {
      isSwitchingTabRef.current = false
    })
    return () => cancelAnimationFrame(id)
  }, [isHorizontal, horizontalTab])

  const handlePanelSizeWidth = (value: number) => {
    useStore.getState().notifyPositionChanged()
    void patch(isHorizontal ? { topPanelWidth: value } : { panelWidth: value })
  }
  const handlePanelSizeHeight = (value: number) => {
    useStore.getState().notifyPositionChanged()
    if (isHorizontal) {
      void patch({ topPanelHeightPx: value })
    } else {
      void patch({
        panelHeightPx: value,
        panelHeight: Math.min(1, Math.max(0.2, value / Math.max(1, viewportWindowH)))
      })
    }
  }
  const handlePanelSizePreset = (width: number, height: number) => {
    useStore.getState().notifyPositionChanged()
    if (isHorizontal) {
      void patch({ topPanelWidth: width, topPanelHeightPx: height })
    } else {
      void patch({
        panelWidth: width,
        panelHeightPx: height,
        panelHeight: Math.min(1, Math.max(0.2, height / Math.max(1, viewportWindowH)))
      })
    }
  }
  const handlePanelSizeReset = () => {
    useStore.getState().notifyPositionChanged()
    if (isHorizontal) {
      void patch({ topPanelWidth: 0, topPanelHeightPx: 0 })
    } else {
      void patch({ panelWidth: PANEL_WIDTH_DEFAULT, panelHeightPx: 0, panelHeight: 0.5 })
    }
  }

  const handleSliderInput = (rawVal: number) => {
    const clamped = Math.min(1.0, Math.max(0.0, rawVal))
    if (Math.abs(clamped - lastTickVal.current) >= 0.05) {
      lastTickVal.current = clamped
      playDialTickSound()
    }
    useStore.setState((s) => ({
      settings: { ...s.settings, verticalOffset: clamped }
    }))
  }

  const handleSliderRelease = (rawVal: number) => {
    const snapped = Math.round(rawVal / 0.05) * 0.05
    const clamped = Math.min(1.0, Math.max(0.0, snapped))
    lastTickVal.current = clamped
    playDialTickSound()
    patch({ verticalOffset: clamped })
  }

  const handleThicknessInput = (rawVal: number) => {
    const clamped = Math.min(7, Math.max(1, Math.round(rawVal)))
    if (clamped !== (settings.hotZoneWidth ?? 3)) {
      playDialTickSound()
      useStore.setState((s) => ({
        settings: { ...s.settings, hotZoneWidth: clamped }
      }))
    }
  }

  const handleThicknessRelease = (rawVal: number) => {
    const clamped = Math.min(7, Math.max(1, Math.round(rawVal)))
    setSliderActive(false)
    playDialTickSound()
    patch({ hotZoneWidth: clamped })
  }

  // ── Hover open delay ────────────────────────────────────────────────────
  const hoverOn = settings.hoverActivation ?? true
  const hoverDelay = normalizeHoverOpenDelay(settings.hoverOpenDelay)
  const formatHoverDelay = (ms: number) =>
    ms === 0 ? (t('behaviour.hoverDelayInstant') || 'Instant') : `${ms} ms`

  const handleHoverDelayInput = (rawVal: number) => {
    const next = normalizeHoverOpenDelay(rawVal)
    if (next !== normalizeHoverOpenDelay(useStore.getState().settings.hoverOpenDelay)) {
      playDialTickSound()
      useStore.setState((s) => ({
        settings: { ...s.settings, hoverOpenDelay: next }
      }))
    }
  }

  const handleHoverDelayRelease = (rawVal: number) => {
    setSliderActive(false)
    playDialTickSound()
    patch({ hoverOpenDelay: normalizeHoverOpenDelay(rawVal) })
  }

  // ── Excluded apps input state ───────────────────────────────────────────
  const [excludedAppDraft, setExcludedAppDraft] = useState('')
  const excludedInputFocusedRef = useRef(false)

  useEffect(() => {
    return () => {
      if (excludedInputFocusedRef.current) {
        excludedInputFocusedRef.current = false
        void window.edge.focusWindow?.(false)?.catch?.(() => {})
        void window.edge.pauseHotkey?.(false)?.catch?.(() => {})
      }
    }
  }, [])

  const handleAddExcludedApp = () => {
    const cleaned = excludedAppDraft.trim()
    if (!cleaned) return
    const current = settings.excludedApps ?? []
    if (current.some((x) => x.toLowerCase() === cleaned.toLowerCase())) {
      setExcludedAppDraft('')
      return
    }
    playButtonClickSound()
    void patch({ excludedApps: [...current, cleaned] })
    setExcludedAppDraft('')
  }

  const handleRemoveExcludedApp = (appName: string) => {
    playButtonClickSound()
    const current = settings.excludedApps ?? []
    void patch({ excludedApps: current.filter((x) => x !== appName) })
  }

  // ── Glass material handlers (Liquid Glass & Frosted strictly separated) ──
  const handleGlassStyleChange = (style: GlassStyle) => {
    void patch({ glassStyle: style })
  }

  const handleFrostIntensityChange = (intensity: number) => {
    void patch({ frostIntensity: intensity, glassStyle: 'frosted' })
  }

  const handleLiquidPreview = (next: LiquidGlassParams) => {
    useStore.setState((s) => ({
      settings: { ...s.settings, glassStyle: 'liquid', liquidGlass: next }
    }))
  }

  const handleLiquidCommit = (next: LiquidGlassParams) => {
    useStore.setState((s) => ({
      settings: { ...s.settings, glassStyle: 'liquid', liquidGlass: next }
    }))
    void patch({ glassStyle: 'liquid', liquidGlass: next })
  }

  const handleGlassLiveChange = (live: boolean) => {
    void patch({ frostLive: live })
  }

  const renderLiquidGlassControls = (layout: 'shelf' | 'stack') => (
    <LiquidGlassControls
      layout={layout}
      glassStyle={glassStyle}
      frostIntensity={frostIntensity}
      params={liquidGlassParams}
      live={glassLive}
      onGlassStyleChange={handleGlassStyleChange}
      onFrostIntensityChange={handleFrostIntensityChange}
      onPreview={handleLiquidPreview}
      onCommit={handleLiquidCommit}
      onLiveChange={handleGlassLiveChange}
      onInteractionStart={() => {
        void window.edge.setInteractive(true)
        setSliderActive(true)
      }}
      onInteractionEnd={() => {
        setSliderActive(false)
      }}
    />
  )

  // ── Shared Flyout / Display / Launch-at-login hooks ─────────────────────
  const [localInlineOpen, setLocalInlineOpen] = useState(false)
  const isTutorial = inlineIndicatorStyle || (typeof window !== 'undefined' && window.location.hash.includes('onboarding'))
  const isFlyoutActive = isTutorial ? localInlineOpen : styleFlyoutOpen
  const indicatorBtnRef = useRef<HTMLButtonElement | null>(null)

  const handleToggleFlyout = (anchorEl?: HTMLElement | null) => {
    if (isTutorial) {
      setLocalInlineOpen(!localInlineOpen)
    } else {
      const nextOpen = !styleFlyoutOpen
      let rect: { x: number; y: number; width: number; height: number } | null = null
      if (nextOpen && anchorEl) {
        const r = anchorEl.getBoundingClientRect()
        rect = { x: r.left, y: r.top, width: r.width, height: r.height }
      }
      setStyleFlyoutOpen(nextOpen, rect)
    }
  }

  const [displays, setDisplays] = useState<DisplayInfo[]>([])
  useEffect(() => {
    const timer = window.setTimeout(() => {
      window.edge.getDisplays().then(setDisplays).catch(() => {})
    }, 250)
    return () => window.clearTimeout(timer)
  }, [])

  useEffect(() => {
    const pullTimer = window.setTimeout(() => {
      void useStore.getState().refreshLaunchAtLogin()
    }, 300)
    const onFocus = () => {
      void useStore.getState().refreshLaunchAtLogin()
    }
    window.addEventListener('focus', onFocus)
    return () => {
      window.clearTimeout(pullTimer)
      window.removeEventListener('focus', onFocus)
    }
  }, [])

  // ── Vertical tab state & scroll memory ──────────────────────────────────
  const activeTab = useStore((s) => s.settingsTab)
  const setActiveTab = useStore((s) => s.setSettingsTab)
  const scrollListRef = useRef<HTMLDivElement>(null)
  const tabScrollPositions = useRef<Record<SettingsTab, number>>({
    behaviour: 0,
    position: 0,
    appearance: 0
  })

  const handleTabSwitch = (newTab: SettingsTab) => {
    if (newTab === activeTab) return
    if (styleFlyoutOpen) setStyleFlyoutOpen(false)
    if (useStore.getState().languageFlyoutOpen) {
      useStore.getState().setLanguageFlyoutOpen(false)
    }
    if (scrollListRef.current) {
      tabScrollPositions.current[activeTab] = scrollListRef.current.scrollTop
    }
    playButtonClickSound()
    setActiveTab(newTab)
  }

  useEffect(() => {
    return () => {
      const s = useStore.getState()
      if (s.styleFlyoutOpen) s.setStyleFlyoutOpen(false)
      if (s.languageFlyoutOpen) s.setLanguageFlyoutOpen(false)
    }
  }, [])

  useEffect(() => {
    if (scrollListRef.current) {
      scrollListRef.current.scrollTop = tabScrollPositions.current[activeTab] ?? 0
    }
  }, [activeTab])

  // ── Shared card builders ────────────────────────────────────────────────

  const renderPanelSizeCard = () => (
    <div className={`${isHorizontal ? 'settings-shelf-card position-col' : 'setting-card'} panel-size-card`}>
      <div className="shelf-card-top">
        <div className="setting-title">{t('position.panelSizeTitle') || 'Panel size'}</div>
        <div className="setting-desc">
          {t('position.panelSizeDesc') || 'Adjust the panel width and height in pixels'}
        </div>
      </div>
      <div className="shelf-card-bottom">
        <PanelSizeControls
          width={panelSizeWidth}
          height={panelSizeHeight}
          widthMin={isHorizontal ? topWidthMin : PANEL_WIDTH_MIN}
          widthMax={isHorizontal ? topWidthMax : PANEL_WIDTH_MAX}
          heightMin={isHorizontal ? TOP_HEIGHT_MIN : PANEL_HEIGHT_MIN}
          heightMax={isHorizontal ? topHeightMax : verticalHeightMax}
          presets={panelSizePresets}
          onWidthChange={handlePanelSizeWidth}
          onHeightChange={handlePanelSizeHeight}
          onPreset={handlePanelSizePreset}
          onReset={handlePanelSizeReset}
          onInteractionStart={() => {
            void window.edge.setInteractive(true)
            setSliderActive(true)
          }}
          onInteractionEnd={() => {
            setSliderActive(false)
          }}
        />
      </div>
    </div>
  )

  const renderHoverDelayCard = (layout: 'shelf' | 'stack') => {
    const isShelf = layout === 'shelf'
    return (
      <div
        className={isShelf ? 'settings-shelf-card hover-delay-card behaviour-col' : 'setting-card'}
        style={{ opacity: hoverOn ? 1 : 0.45, transition: 'opacity 0.2s ease' }}
      >
        <div className="shelf-card-top">
          <div className="setting-slider-header">
            <div>
              <div className="setting-title">{t('behaviour.hoverDelayTitle') || 'Open Delay'}</div>
              <div className="setting-desc">
                {hoverOn ? (t('behaviour.hoverDelayDesc') || 'Wait this long at the edge before the shelf slides open') : t('behaviour.disabledHoverOff')}
              </div>
            </div>
            <div
              className="setting-slider-val"
              style={isShelf ? { flexShrink: 0, padding: '2px 8px', fontSize: 11, fontWeight: 600, borderRadius: 6 } : { flexShrink: 0 }}
            >
              {formatHoverDelay(hoverDelay)}
            </div>
          </div>
        </div>
        <div className="shelf-card-bottom">
          <div className="setting-slider-wrap" style={isShelf ? { gap: 4, padding: '2px 0' } : undefined}>
            <WakeSlider
              ariaLabel={t('behaviour.hoverDelayTitle') || 'Open Delay'}
              min={HOVER_OPEN_DELAY_MIN}
              max={HOVER_OPEN_DELAY_MAX}
              step={HOVER_OPEN_DELAY_STEP}
              bars={28}
              height={28}
              restHeight={8}
              gap={3}
              value={hoverDelay}
              disabled={!hoverOn}
              onStart={() => {
                void window.edge.setInteractive(true)
                setSliderActive(true)
              }}
              onRelease={(val) => {
                handleHoverDelayRelease(val)
              }}
              onChange={(val) => {
                handleHoverDelayInput(val)
              }}
            />
            <div className="setting-slider-labels" style={isShelf ? { marginTop: 2 } : undefined}>
              {[HOVER_OPEN_DELAY_MIN, 500, HOVER_OPEN_DELAY_MAX].map((ms) => {
                const active = hoverDelay === ms
                return (
                  <button
                    key={ms}
                    type="button"
                    disabled={!hoverOn}
                    className={`slider-label-btn${active ? ' active' : ''}`}
                    style={isShelf ? { fontSize: 10, padding: '2px 8px' } : undefined}
                    onClick={() => {
                      if (hoverOn && !active) {
                        playDialTickSound()
                        patch({ hoverOpenDelay: ms })
                      }
                    }}
                  >
                    {formatHoverDelay(ms)}
                  </button>
                )
              })}
            </div>
          </div>
        </div>
      </div>
    )
  }

  const renderDisplayPills = (compactShelf: boolean) => {
    if (displays.length === 0) {
      return <div className="pill disabled">{t('position.loadingDisplays')}</div>
    }
    const currentDisplay = displays.find((disp) => disp.isCurrent)
    const activeDisplayId = currentDisplay
      ? currentDisplay.id
      : (settings.stickDisplayId ?? displays.find((disp) => disp.isPrimary)?.id ?? displays[0]?.id)

    return displays.map((d) => {
      const isActive = activeDisplayId === d.id
      const displayName = d.isPrimary ? t('position.primaryDisplay') : d.name
      return (
        <button
          key={d.id}
          type="button"
          className={`pill display-pill ${isActive ? 'active' : ''}`}
          onClick={() => {
            playButtonClickSound()
            patch({ stickDisplayId: d.id })
            useStore.getState().notifyPositionChanged()
          }}
        >
          <span className="pill-name">{displayName}</span>
          {!compactShelf && <span className="pill-res">{d.resolution}</span>}
          {compactShelf && displays.length === 1 && <span className="pill-res">{d.resolution}</span>}
        </button>
      )
    })
  }

  const renderThemeAndTypeCard = (layout: 'shelf' | 'stack') => {
    const isShelf = layout === 'shelf'
    const currentTheme = settings.theme ?? 'system'
    const themeOpts: Array<{ label: string; val: 'system' | 'light' | 'dark' }> = [
      { label: t('appearance.themeSystem') || 'System', val: 'system' },
      { label: t('appearance.themeLight') || 'Light', val: 'light' },
      { label: t('appearance.themeDark') || 'Dark', val: 'dark' }
    ]
    const fontOpts = [
      { label: t('appearance.small'), val: 0.85 },
      { label: t('appearance.normal'), val: 1.0 },
      { label: t('appearance.large'), val: 1.15 }
    ]

    if (isShelf) {
      return (
        <div className="settings-shelf-card theme-card compact-rows-card appearance-col">
          <div className="shelf-card-top">
            <div className="setting-title">{t('appearance.displayBasicsTitle') || 'Theme & Text'}</div>
          </div>
          <div className="shelf-card-bottom compact-fields-stack">
            <div className="compact-field-row">
              <span className="compact-field-label">{t('appearance.themeShort') || t('appearance.themeTitle') || 'Theme'}</span>
              <div className="setting-pills">
                {themeOpts.map((opt) => (
                  <button
                    key={opt.val}
                    type="button"
                    className={`pill ${currentTheme === opt.val ? 'active' : ''}`}
                    onClick={() => {
                      playButtonClickSound()
                      void patch({ theme: opt.val })
                    }}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="compact-field-row">
              <span className="compact-field-label">{t('appearance.textSizeShort') || t('appearance.textSizeTitle') || 'Text'}</span>
              <div className="setting-pills">
                {fontOpts.map((opt) => (
                  <button
                    key={opt.val}
                    type="button"
                    className={`pill ${Math.abs((settings.fontSizeScale ?? 1.0) - opt.val) < 0.05 ? 'active' : ''}`}
                    onClick={() => {
                      playButtonClickSound()
                      void patch({ fontSizeScale: opt.val })
                    }}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      )
    }

    return (
      <div className="setting-card grouped-setting-card">
        <div className="grouped-block">
          <div className="shelf-card-top">
            <div className="setting-title">{t('appearance.themeTitle') || 'Theme'}</div>
            <div className="setting-desc">{t('appearance.themeDesc') || 'Match Windows or force Light / Dark glass'}</div>
          </div>
          <div className="shelf-card-bottom">
            <div className="setting-pills">
              {themeOpts.map((opt) => (
                <button
                  key={opt.val}
                  type="button"
                  className={`pill ${currentTheme === opt.val ? 'active' : ''}`}
                  onClick={() => {
                    playButtonClickSound()
                    void patch({ theme: opt.val })
                  }}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="setting-inner-divider" />

        <div className="grouped-block">
          <div className="shelf-card-top">
            <div className="setting-title">{t('appearance.textSizeTitle')}</div>
            <div className="setting-desc">{t('appearance.textSizeDesc')}</div>
          </div>
          <div className="shelf-card-bottom">
            <div className="setting-pills">
              {fontOpts.map((opt) => (
                <button
                  key={opt.val}
                  type="button"
                  className={`pill ${Math.abs((settings.fontSizeScale ?? 1.0) - opt.val) < 0.05 ? 'active' : ''}`}
                  onClick={() => {
                    playButtonClickSound()
                    void patch({ fontSizeScale: opt.val })
                  }}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>
    )
  }

  const renderFeedbackCard = (layout: 'shelf' | 'stack') => {
    const isShelf = layout === 'shelf'
    const indicatorOn = settings.showCopyIndicator ?? true
    const soundOn = settings.soundEffects ?? true

    const styleTriggerBtn = (
      <button
        ref={indicatorBtnRef}
        type="button"
        className={`icon-btn style-preview-toggle-btn ${isFlyoutActive ? 'active' : ''}`}
        title={isFlyoutActive ? t('appearance.closeStyleSelector') : t('appearance.openStyleSelector')}
        onClick={(e) => {
          playButtonClickSound()
          handleToggleFlyout(e.currentTarget)
        }}
      >
        {isFlyoutActive ? <CloseIcon /> : <ChevronRightIcon />}
      </button>
    )

    if (isShelf) {
      return (
        <div className="settings-shelf-card feedback-card beacon-toggle-card copy-card compact-rows-card appearance-col">
          <div className="shelf-card-top">
            <div className="setting-title">{t('appearance.feedbackTitle') || t('appearance.audioAndFeedback') || 'Feedback'}</div>
          </div>
          <div className="shelf-card-bottom compact-toggle-stack">
            <div className="compact-toggle-row" title={t('appearance.copyIndicatorDesc')}>
              <span className="compact-row-title">{t('appearance.copyIndicatorTitle')}</span>
              <div className="compact-row-actions">
                {indicatorOn && styleTriggerBtn}
                <Toggle
                  checked={indicatorOn}
                  onChange={(v) => patch({ showCopyIndicator: v })}
                />
              </div>
            </div>
            <div className="setting-inner-divider" />
            <div className="compact-toggle-row" title={t('behaviour.soundEffectsDesc')}>
              <span className="compact-row-title">{t('behaviour.soundEffectsTitle')}</span>
              <div className="compact-row-actions">
                <Toggle
                  checked={soundOn}
                  onChange={(v) => {
                    if (v) playToggleSound(true)
                    patch({ soundEffects: v })
                  }}
                />
              </div>
            </div>
          </div>
        </div>
      )
    }

    return (
      <div className="setting-card grouped-setting-card">
        <div className="shelf-card-inline">
          <div className="shelf-card-inline-text">
            <div className="setting-title">{t('appearance.copyIndicatorTitle')}</div>
            <div className="setting-desc">{t('appearance.copyIndicatorDesc')}</div>
          </div>
          <div className="shelf-card-inline-action">
            <Toggle
              checked={indicatorOn}
              onChange={(v) => patch({ showCopyIndicator: v })}
            />
          </div>
        </div>

        {indicatorOn && (
          <>
            <div className="setting-inner-divider" />
            <div className="shelf-card-inline">
              <div className="shelf-card-inline-text">
                <div className="setting-title">{t('appearance.indicatorStyleTitle')}</div>
                <div className="setting-desc">{t('appearance.indicatorStyleDesc')}</div>
              </div>
              <div className="shelf-card-inline-action">
                {styleTriggerBtn}
              </div>
            </div>

            {isTutorial && localInlineOpen && (
              <motion.div
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: 'auto' }}
                exit={{ opacity: 0, height: 0 }}
                transition={{ duration: 0.22, ease: 'easeOut' }}
                style={{ overflow: 'hidden', marginTop: 8, marginBottom: 4 }}
              >
                <div style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(2, 1fr)',
                  gap: 10,
                  padding: 12,
                  background: 'var(--bg-inset)',
                  borderRadius: 12,
                  border: '1px solid var(--blade-border)'
                }}>
                  {[
                    { id: 'logo' as const, label: t('appearance.logoStyle'), Icon: LogoIndicatorIcon },
                    { id: 'check' as const, label: t('appearance.tickStyle'), Icon: TickIndicatorIcon },
                    { id: 'copy' as const, label: t('appearance.copyStyle'), Icon: CopyIndicatorIcon },
                    { id: 'sparkle' as const, label: t('appearance.sparkleStyle'), Icon: SparkleIndicatorIcon }
                  ].map(({ id, label, Icon }) => (
                    <div
                      key={id}
                      onClick={() => {
                        playButtonClickSound()
                        patch({ copyIndicatorStyle: id })
                      }}
                      style={{
                        background: (settings.copyIndicatorStyle || 'logo') === id ? 'var(--bg-card-hover-strong)' : 'var(--bg-card)',
                        border: '1px solid transparent',
                        borderRadius: 10,
                        padding: '12px 8px',
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        justifyContent: 'center',
                        cursor: 'pointer',
                        gap: 8,
                        color: 'var(--text-primary)',
                        transition: 'all 0.2s ease'
                      }}
                    >
                      <div style={{ height: 36, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                        <Icon fillColor="currentColor" size={30} />
                      </div>
                      <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-primary)' }}>{label}</div>
                    </div>
                  ))}
                </div>
              </motion.div>
            )}
          </>
        )}

        <div className="setting-inner-divider" />

        <div className="shelf-card-inline">
          <div className="shelf-card-inline-text">
            <div className="setting-title">{t('behaviour.soundEffectsTitle')}</div>
            <div className="setting-desc">{t('behaviour.soundEffectsDesc')}</div>
          </div>
          <div className="shelf-card-inline-action">
            <Toggle
              checked={soundOn}
              onChange={(v) => {
                if (v) playToggleSound(true)
                patch({ soundEffects: v })
              }}
            />
          </div>
        </div>
      </div>
    )
  }

  const renderExcludedAppsInput = () => {
    const apps = settings.excludedApps ?? []
    return (
      <div className="excluded-apps-wrap">
        <div className="excluded-apps-input-row">
          <input
            type="text"
            className="excluded-apps-input"
            placeholder={t('behaviour.excludedAppsPlaceholder') || 'e.g. KeePass.exe'}
            value={excludedAppDraft}
            onChange={(e) => setExcludedAppDraft(e.target.value)}
            onPointerDown={() => {
              excludedInputFocusedRef.current = true
              void window.edge.focusWindow?.(true)?.catch?.(() => {})
              void window.edge.pauseHotkey?.(true)?.catch?.(() => {})
            }}
            onFocus={() => {
              excludedInputFocusedRef.current = true
              void window.edge.focusWindow?.(true)?.catch?.(() => {})
              void window.edge.pauseHotkey?.(true)?.catch?.(() => {})
            }}
            onBlur={() => {
              excludedInputFocusedRef.current = false
              void window.edge.focusWindow?.(false)?.catch?.(() => {})
              void window.edge.pauseHotkey?.(false)?.catch?.(() => {})
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                e.stopPropagation()
                handleAddExcludedApp()
              } else if (e.key === 'Escape') {
                e.stopPropagation()
                ;(e.currentTarget as HTMLInputElement).blur()
              }
            }}
            spellCheck={false}
          />
          <button
            type="button"
            className="excluded-apps-add-btn"
            disabled={!excludedAppDraft.trim()}
            onClick={handleAddExcludedApp}
          >
            {t('behaviour.excludedAppsAdd') || 'Add'}
          </button>
        </div>
        {apps.length > 0 && (
          <div className="excluded-apps-chips">
            {apps.map((appName) => (
              <span key={appName} className="excluded-app-chip">
                <span>{appName}</span>
                <button
                  type="button"
                  aria-label={`Remove ${appName}`}
                  onClick={() => handleRemoveExcludedApp(appName)}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        )}
      </div>
    )
  }

  const PersistentFooter = (
    <div className="settings-quit-row">
      <button
        type="button"
        className="subtle-quit-btn"
        onClick={() => {
          playButtonClickSound()
          void window.edge.quitApp()
        }}
      >
        <LogOutIcon width={13} height={13} />
        <span>{t('tray.quit')}</span>
      </button>
    </div>
  )

  const capacityOptions = [
    { label: '100', val: 100 },
    { label: '250', val: 250 },
    { label: '500', val: 500 },
    { label: '1000', val: 1000 }
  ]

  const autoDeleteOptions = [
    { label: t('behaviour.never'), val: 0 },
    { label: '1h', val: 1 },
    { label: '6h', val: 6 },
    { label: '24h', val: 24 },
    { label: '7d', val: 168 }
  ]

  const hoverAreaOptions = [
    { label: t('appearance.small'), val: 0.25 },
    { label: t('position.medium'), val: 0.4 },
    { label: t('appearance.large'), val: 0.6 }
  ]

  // ── Horizontal Layout (Top Dock Position) ────────────────────────────────
  if (isHorizontal) {
    const handleShelfWheel = (e: React.WheelEvent<HTMLDivElement>) => {
      if (e.deltaY !== 0 && Math.abs(e.deltaY) >= Math.abs(e.deltaX)) {
        e.currentTarget.scrollLeft += e.deltaY
      }
    }

    const handleShelfScroll = (e: React.UIEvent<HTMLDivElement>) => {
      if (isSwitchingTabRef.current) return
      if (styleFlyoutOpen) setStyleFlyoutOpen(false)
      if (languageFlyoutOpen) setLanguageFlyoutOpen(false)
      horizontalTabScrollPositions.current[horizontalTab] = e.currentTarget.scrollLeft
    }

    return (
      <div className="settings-horizontal-shelf">
        <div
          className="settings-shelf-track tab-view"
          ref={shelfTrackRef}
          onWheel={handleShelfWheel}
          onScroll={handleShelfScroll}
        >
          {/* ── TAB 1: BEHAVIOUR (General, Activation, Clipboard, Privacy) ── */}
          {horizontalTab === 'behaviour' && (
            <>
              {/* Card 1: Hotkey & Hover Activation */}
              <div className="settings-shelf-card activation-card hotkey-card compact-rows-card behaviour-col">
                <div className="shelf-card-top">
                  <div className="setting-title">{t('tabs.activationShortcuts') || 'Shortcuts & Hover'}</div>
                </div>
                <div className="shelf-card-bottom compact-fields-stack">
                  <HotkeyRecorder
                    hotkey={settings.toggleHotkey || 'Alt+C'}
                    onChange={(nextHotkey) => {
                      patch({ toggleHotkey: nextHotkey })
                      pushToast({
                        id: Date.now().toString(),
                        message: t('toast.shortcutUpdated', { shortcut: nextHotkey }),
                        tone: 'info'
                      })
                    }}
                  />
                  <div className="compact-dual-toggles">
                    <div
                      className="compact-mini-toggle"
                      title={hoverOn ? t('behaviour.hoverActivationDescOn') : t('behaviour.hoverActivationDescOff', { shortcut: settings.toggleHotkey || 'Alt+C' })}
                    >
                      <span className="compact-row-title">{t('behaviour.hoverActivationTitle')}</span>
                      <Toggle
                        checked={hoverOn}
                        onChange={(v) => patch({ hoverActivation: v })}
                      />
                    </div>
                    <div className="compact-v-sep" />
                    <div
                      className="compact-mini-toggle"
                      style={{ opacity: hoverOn ? 1 : 0.45 }}
                      title={hoverOn ? t('behaviour.fullscreenProtectionDesc') : t('behaviour.disabledHoverOff')}
                    >
                      <span className="compact-row-title">{t('behaviour.fullscreenProtectionTitle')}</span>
                      <Toggle
                        checked={hoverOn ? settings.suppressInFullscreen : false}
                        onChange={(v) => hoverOn && patch({ suppressInFullscreen: v })}
                        disabled={!hoverOn}
                      />
                    </div>
                  </div>
                </div>
              </div>

              {/* Card 2: Hover Open Delay */}
              {renderHoverDelayCard('shelf')}

              {/* Card 3: History & Retention */}
              <div className="settings-shelf-card storage-card autodelete-card compact-rows-card behaviour-col">
                <div className="shelf-card-top">
                  <div className="setting-title">{t('tabs.storageRetention') || 'History & Retention'}</div>
                </div>
                <div className="shelf-card-bottom compact-fields-stack">
                  <div className="compact-field-row" title={t('behaviour.capacityDesc')}>
                    <span className="compact-field-label">{t('behaviour.capacityShort') || t('behaviour.capacityTitle')}</span>
                    <div className="setting-pills" style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 2 }}>
                      {capacityOptions.map((opt) => (
                        <button
                          key={opt.val}
                          type="button"
                          className={`pill ${settings.historyLimit === opt.val ? 'active' : ''}`}
                          onClick={() => { playButtonClickSound(); patch({ historyLimit: opt.val }) }}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="compact-field-row" title={t('behaviour.autoDeleteDesc')}>
                    <span className="compact-field-label">{t('behaviour.autoDeleteShort') || t('behaviour.autoDeleteTitle')}</span>
                    <div className="setting-pills" style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: 2 }}>
                      {autoDeleteOptions.map((opt) => (
                        <button
                          key={opt.val}
                          type="button"
                          className={`pill ${settings.autoDeleteHours === opt.val ? 'active' : ''}`}
                          onClick={() => { playButtonClickSound(); patch({ autoDeleteHours: opt.val }) }}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              </div>

              {/* Card 4: Clipboard Rules */}
              <div className="settings-shelf-card rules-card order-card compact-rows-card behaviour-col">
                <div className="shelf-card-top">
                  <div className="setting-title">{t('tabs.clipboardRules') || 'Clipboard Rules'}</div>
                </div>
                <div className="shelf-card-bottom compact-toggle-stack">
                  <div className="compact-toggle-row" title={t('behaviour.movePastedToTopDesc')}>
                    <span className="compact-row-title">{t('behaviour.movePastedToTopTitle')}</span>
                    <Toggle
                      checked={settings.movePastedToTop ?? true}
                      onChange={(v) => patch({ movePastedToTop: v })}
                    />
                  </div>
                  <div className="setting-inner-divider" />
                  <div className="compact-toggle-row" title={t('behaviour.pinnedDefaultExpandedDesc')}>
                    <span className="compact-row-title">{t('behaviour.pinnedDefaultExpandedTitle') || 'Expand Pinned by Default'}</span>
                    <Toggle
                      checked={settings.pinnedDefaultExpanded ?? false}
                      onChange={(v) => patch({ pinnedDefaultExpanded: v })}
                    />
                  </div>
                </div>
              </div>

              {/* Card 5: Privacy & Excluded Apps */}
              <div className="settings-shelf-card privacy-card incognito-card compact-rows-card behaviour-col">
                <div className="shelf-card-top">
                  <div className="compact-dual-toggles">
                    <div className="compact-mini-toggle" title={t('behaviour.incognitoDesc')}>
                      <span className="compact-row-title">{t('behaviour.incognitoTitle')}</span>
                      <Toggle
                        checked={settings.incognito}
                        onChange={(v) => patch({ incognito: v })}
                      />
                    </div>
                    <div className="compact-v-sep" />
                    <div className="compact-mini-toggle" title={t('behaviour.clearUnpinnedDesc')}>
                      <span className="compact-row-title">{t('behaviour.clearUnpinnedShort') || t('behaviour.clearUnpinnedTitle')}</span>
                      <Toggle
                        checked={settings.clearUnpinnedOnRestart}
                        onChange={(v) => patch({ clearUnpinnedOnRestart: v })}
                      />
                    </div>
                  </div>
                </div>
                <div className="shelf-card-bottom">
                  {renderExcludedAppsInput()}
                </div>
              </div>

              {/* Card 6: System & Language */}
              <div className="settings-shelf-card system-card compact-rows-card behaviour-col">
                <div className="shelf-card-top">
                  <div className="setting-title">{t('tabs.generalStartup') || 'System'}</div>
                </div>
                <div className="shelf-card-bottom compact-fields-stack">
                  <button
                    type="button"
                    className={`language-shelf-btn language-toggle-btn ${languageFlyoutOpen ? 'flyout-open' : ''}`}
                    onClick={(e) => {
                      playButtonClickSound()
                      const rect = e.currentTarget.getBoundingClientRect()
                      setLanguageFlyoutOpen(!languageFlyoutOpen, rect)
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0, overflow: 'hidden' }}>
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ opacity: 0.65, flexShrink: 0 }}>
                        <circle cx="12" cy="12" r="10"/>
                        <line x1="2" y1="12" x2="22" y2="12"/>
                        <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>
                      </svg>
                      <span style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {getLangLabel(selectedLang)}
                      </span>
                    </div>
                    <motion.span
                      animate={{ rotate: languageFlyoutOpen ? 180 : 0 }}
                      transition={{ duration: 0.2 }}
                      style={{ display: 'flex', alignItems: 'center', opacity: 0.65, flexShrink: 0, marginLeft: 6 }}
                    >
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                        <path d="m6 9 6 6 6-6"/>
                      </svg>
                    </motion.span>
                  </button>
                  <div className="compact-toggle-row" title={t('behaviour.launchAtLoginDesc')}>
                    <span className="compact-row-title">{t('behaviour.launchAtLoginTitle')}</span>
                    <Toggle
                      checked={settings.launchAtLogin}
                      onChange={(v) => {
                        useStore.setState((s) => ({
                          settings: { ...s.settings, launchAtLogin: v }
                        }))
                        void patch({ launchAtLogin: v })
                      }}
                    />
                  </div>
                </div>
              </div>

              {/* Quit tile (sole terminal action, lives cleanly at end of General tab) */}
              <div className="settings-shelf-card quit-card">
                <button
                  type="button"
                  className="shelf-quit-tile"
                  onClick={() => {
                    playButtonClickSound()
                    void window.edge.quitApp()
                  }}
                >
                  <LogOutIcon width={13} height={13} />
                  <span>{t('tray.quit')}</span>
                </button>
              </div>
            </>
          )}

          {/* ── TAB 2: POSITION (Dock & Display, Size, Trigger Zone) ── */}
          {horizontalTab === 'position' && (
            <>
              {/* Card 1: Dock Edge & Target Display */}
              <div className="settings-shelf-card placement-card display-card compact-rows-card position-col">
                <div className="shelf-card-top">
                  <div className="setting-title">{t('position.edgePlacementTitle')}</div>
                </div>
                <div className="shelf-card-bottom compact-fields-stack">
                  <div className="placement-3way-wrap shelf-placement-3way">
                    <button
                      type="button"
                      className={`pill ${(edgeTransition?.active ? edgeTransition.to === 'left' : settings.stickPosition === 'left') ? 'active' : ''} ${edgeTransition?.active && edgeTransition.to === 'left' ? 'transitioning' : ''}`}
                      disabled={edgeTransition?.active}
                      onClick={() => { void startEdgeTransition('left') }}
                    >
                      {t('position.leftEdge') || 'Left Edge'}
                    </button>
                    <button
                      type="button"
                      className={`pill ${(edgeTransition?.active ? edgeTransition.to === 'top' : settings.stickPosition === 'top') ? 'active' : ''} ${edgeTransition?.active && edgeTransition.to === 'top' ? 'transitioning' : ''}`}
                      disabled={edgeTransition?.active}
                      onClick={() => { void startEdgeTransition('top') }}
                    >
                      {t('position.topEdge') || 'Top Edge'}
                    </button>
                    <button
                      type="button"
                      className={`pill ${(edgeTransition?.active ? edgeTransition.to === 'right' : settings.stickPosition === 'right') ? 'active' : ''} ${edgeTransition?.active && edgeTransition.to === 'right' ? 'transitioning' : ''}`}
                      disabled={edgeTransition?.active}
                      onClick={() => { void startEdgeTransition('right') }}
                    >
                      {t('position.rightEdge') || 'Right Edge'}
                    </button>
                  </div>
                  <div className="setting-pills display-inline-pills">
                    {renderDisplayPills(true)}
                  </div>
                </div>
              </div>

              {/* Card 2: Panel Size */}
              {renderPanelSizeCard()}

              {/* Card 3: Hover Area Length & Edge Hint */}
              <div
                className="settings-shelf-card trigger-bar-card beacon-card compact-rows-card position-col"
                style={{ opacity: hoverOn ? 1 : 0.45, transition: 'opacity 0.2s ease' }}
              >
                <div className="shelf-card-top">
                  <div className="setting-title">{t('position.triggerZone') || 'Trigger Zone'}</div>
                </div>
                <div className="shelf-card-bottom compact-fields-stack">
                  <div className="compact-field-row" title={t('position.hoverAreaSizeDesc')}>
                    <span className="compact-field-label">{t('position.hoverAreaShort') || t('position.hoverAreaSizeTitle')}</span>
                    <div className="setting-pills" style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 2 }}>
                      {hoverAreaOptions.map((opt) => (
                        <button
                          key={opt.val}
                          type="button"
                          className={`pill ${Math.abs(settings.hotZoneHeight - opt.val) < 0.08 ? 'active' : ''}`}
                          onClick={() => {
                            playButtonClickSound()
                            patch({ hotZoneHeight: opt.val })
                          }}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="compact-toggle-row" title={t('position.edgeLocationHintDesc')}>
                    <span className="compact-row-title">{t('position.edgeLocationHintTitle')}</span>
                    <Toggle
                      checked={settings.showEdgeLocationHint ?? false}
                      onChange={(v) => patch({ showEdgeLocationHint: v })}
                    />
                  </div>
                </div>
              </div>

              {/* Card 4: Edge Trigger Thickness */}
              <div
                className="settings-shelf-card trigger-thickness-card position-col"
                style={{ opacity: hoverOn ? 1 : 0.45, transition: 'opacity 0.2s ease' }}
              >
                <div className="shelf-card-top">
                  <div className="setting-slider-header">
                    <div>
                      <div className="setting-title">{t('position.edgeTriggerThicknessTitle')}</div>
                      <div className="setting-desc">{t('position.edgeTriggerThicknessDesc')}</div>
                    </div>
                    <div className="setting-slider-val" style={{ flexShrink: 0, padding: '2px 8px', fontSize: 11, fontWeight: 600, borderRadius: 6 }}>
                      {`${settings.hotZoneWidth ?? 3}px`}
                    </div>
                  </div>
                </div>
                <div className="shelf-card-bottom">
                  <div className="setting-slider-wrap" style={{ gap: 4, padding: '2px 0' }}>
                    <WakeSlider
                      ariaLabel={t('position.edgeTriggerThicknessTitle')}
                      min={1}
                      max={7}
                      step={1}
                      bars={28}
                      height={28}
                      restHeight={8}
                      gap={3}
                      value={settings.hotZoneWidth ?? 3}
                      onStart={() => {
                        void window.edge.setInteractive(true)
                        setSliderActive(true)
                      }}
                      onRelease={(val) => { handleThicknessRelease(val) }}
                      onChange={(val) => { handleThicknessInput(val) }}
                    />
                    <div className="setting-slider-labels" style={{ marginTop: 2 }}>
                      {[
                        { label: 'Min', val: 1 },
                        { label: 'Mid', val: 4 },
                        { label: 'Max', val: 7 }
                      ].map((preset) => {
                        const currentPx = settings.hotZoneWidth ?? 3
                        const active = currentPx === preset.val
                        return (
                          <button
                            key={preset.val}
                            type="button"
                            className={`slider-label-btn${active ? ' active' : ''}`}
                            style={{ fontSize: 10, padding: '2px 8px' }}
                            onClick={() => {
                              if (currentPx !== preset.val) {
                                handleThicknessRelease(preset.val)
                              }
                            }}
                          >
                            {preset.label}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                </div>
              </div>
            </>
          )}

          {/* ── TAB 3: APPEARANCE (Glass Material, Theme & Text, Feedback) ── */}
          {horizontalTab === 'appearance' && (
            <>
              {renderLiquidGlassControls('shelf')}
              {renderThemeAndTypeCard('shelf')}
              {renderFeedbackCard('shelf')}
            </>
          )}
        </div>
      </div>
    )
  }

  // ── Vertical Layout (Left / Right Dock Position) ─────────────────────────
  const maxTabLen = Math.max(...TABS.map((tab) => tab.label.length))
  const tabFontSize = maxTabLen > 15 ? '9px' : maxTabLen > 13 ? '9.5px' : maxTabLen > 11 ? '10px' : maxTabLen > 9 ? '10.8px' : '11.5px'
  const tabLetterSpacing = maxTabLen > 13 ? '-0.03em' : maxTabLen > 10 ? '-0.015em' : '0'

  return (
    <div
      style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden', position: 'relative' }}
    >
      {/* Fixed Segmented Tab Bar */}
      <div className="settings-fixed-header">
        <div className="settings-tab-bar">
          {TABS.map((tab) => {
            const active = activeTab === tab.id
            return (
              <button
                key={tab.id}
                type="button"
                className={`settings-tab-btn${active ? ' active' : ''}`}
                onClick={() => handleTabSwitch(tab.id)}
                style={{
                  fontSize: `calc(${tabFontSize} * var(--font-scale, 1))`,
                  letterSpacing: tabLetterSpacing
                }}
              >
                <span className="settings-tab-text">{tab.label}</span>
              </button>
            )
          })}
        </div>
      </div>

      {/* Scrollable Tab Content */}
      <div className="settings-scroll-list" ref={scrollListRef}>
        <AnimatePresence mode="wait">
          {/* ── TAB 1: BEHAVIOUR ── */}
          {activeTab === 'behaviour' && (
            <motion.div
              key="tab-behaviour"
              initial={{ opacity: 0, scale: 0.98, y: 4 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.98, y: -4 }}
              transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
            >
              {/* Group 1: Activation & Shortcuts */}
              <div className="setting-card grouped-setting-card">
                <div className="grouped-block">
                  <div className="shelf-card-top">
                    <div className="setting-title">{t('behaviour.toggleHotkeyTitle')}</div>
                    <div className="setting-desc">{t('behaviour.toggleHotkeyDesc')}</div>
                  </div>
                  <div className="shelf-card-bottom">
                    <HotkeyRecorder
                      hotkey={settings.toggleHotkey || 'Alt+C'}
                      onChange={(nextHotkey) => {
                        patch({ toggleHotkey: nextHotkey })
                        pushToast({
                          id: Date.now().toString(),
                          message: t('toast.shortcutUpdated', { shortcut: nextHotkey }),
                          tone: 'info'
                        })
                      }}
                    />
                  </div>
                </div>

                <div className="setting-inner-divider" />

                <div className="shelf-card-inline">
                  <div className="shelf-card-inline-text">
                    <div className="setting-title">{t('behaviour.hoverActivationTitle')}</div>
                    <div className="setting-desc">
                      {hoverOn
                        ? t('behaviour.hoverActivationDescOn')
                        : t('behaviour.hoverActivationDescOff', { shortcut: settings.toggleHotkey || 'Alt+C' })}
                    </div>
                  </div>
                  <div className="shelf-card-inline-action">
                    <Toggle
                      checked={hoverOn}
                      onChange={(v) => patch({ hoverActivation: v })}
                    />
                  </div>
                </div>

                <div className="setting-inner-divider" />

                <div className="shelf-card-inline" style={{ opacity: hoverOn ? 1 : 0.45, transition: 'opacity 0.2s ease' }}>
                  <div className="shelf-card-inline-text">
                    <div className="setting-title">{t('behaviour.fullscreenProtectionTitle')}</div>
                    <div className="setting-desc">
                      {hoverOn ? t('behaviour.fullscreenProtectionDesc') : t('behaviour.disabledHoverOff')}
                    </div>
                  </div>
                  <div className="shelf-card-inline-action">
                    <Toggle
                      checked={hoverOn ? settings.suppressInFullscreen : false}
                      onChange={(v) => hoverOn && patch({ suppressInFullscreen: v })}
                      disabled={!hoverOn}
                    />
                  </div>
                </div>
              </div>

              {/* Hover Open Delay */}
              {renderHoverDelayCard('stack')}

              {/* Group 2: Clipboard History & Rules */}
              <div className="setting-card grouped-setting-card">
                <div className="grouped-block">
                  <div className="shelf-card-top">
                    <div className="setting-title">{t('behaviour.capacityTitle')}</div>
                    <div className="setting-desc">{t('behaviour.capacityDesc')}</div>
                  </div>
                  <div className="shelf-card-bottom">
                    <div className="setting-pills">
                      {capacityOptions.map((opt) => (
                        <button
                          key={opt.val}
                          type="button"
                          className={`pill ${settings.historyLimit === opt.val ? 'active' : ''}`}
                          onClick={() => { playButtonClickSound(); patch({ historyLimit: opt.val }) }}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="setting-inner-divider" />

                <div className="grouped-block">
                  <div className="shelf-card-top">
                    <div className="setting-title">{t('behaviour.autoDeleteTitle')}</div>
                    <div className="setting-desc">{t('behaviour.autoDeleteDesc')}</div>
                  </div>
                  <div className="shelf-card-bottom">
                    <div className="setting-pills">
                      {autoDeleteOptions.map((opt) => (
                        <button
                          key={opt.val}
                          type="button"
                          className={`pill ${settings.autoDeleteHours === opt.val ? 'active' : ''}`}
                          onClick={() => { playButtonClickSound(); patch({ autoDeleteHours: opt.val }) }}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="setting-inner-divider" />

                <div className="shelf-card-inline">
                  <div className="shelf-card-inline-text">
                    <div className="setting-title">{t('behaviour.movePastedToTopTitle')}</div>
                    <div className="setting-desc">{t('behaviour.movePastedToTopDesc')}</div>
                  </div>
                  <div className="shelf-card-inline-action">
                    <Toggle
                      checked={settings.movePastedToTop ?? true}
                      onChange={(v) => patch({ movePastedToTop: v })}
                    />
                  </div>
                </div>

                <div className="setting-inner-divider" />

                <div className="shelf-card-inline">
                  <div className="shelf-card-inline-text">
                    <div className="setting-title">{t('behaviour.pinnedDefaultExpandedTitle') || 'Expand Pinned by Default'}</div>
                    <div className="setting-desc">{t('behaviour.pinnedDefaultExpandedDesc') || 'Show pinned items immediately without clicking to expand'}</div>
                  </div>
                  <div className="shelf-card-inline-action">
                    <Toggle
                      checked={settings.pinnedDefaultExpanded ?? false}
                      onChange={(v) => patch({ pinnedDefaultExpanded: v })}
                    />
                  </div>
                </div>

                <div className="setting-inner-divider" />

                <div className="shelf-card-inline">
                  <div className="shelf-card-inline-text">
                    <div className="setting-title">{t('behaviour.clearUnpinnedTitle')}</div>
                    <div className="setting-desc">{t('behaviour.clearUnpinnedDesc')}</div>
                  </div>
                  <div className="shelf-card-inline-action">
                    <Toggle
                      checked={settings.clearUnpinnedOnRestart}
                      onChange={(v) => patch({ clearUnpinnedOnRestart: v })}
                    />
                  </div>
                </div>
              </div>

              {/* Group 3: Privacy & Excluded Apps */}
              <div className="setting-card grouped-setting-card">
                <div className="shelf-card-inline">
                  <div className="shelf-card-inline-text">
                    <div className="setting-title">{t('behaviour.incognitoTitle')}</div>
                    <div className="setting-desc">{t('behaviour.incognitoDesc')}</div>
                  </div>
                  <div className="shelf-card-inline-action">
                    <Toggle
                      checked={settings.incognito}
                      onChange={(v) => patch({ incognito: v })}
                    />
                  </div>
                </div>

                <div className="setting-inner-divider" />

                <div className="grouped-block">
                  <div className="shelf-card-top">
                    <div className="setting-title">{t('behaviour.excludedAppsTitle') || 'Excluded Apps'}</div>
                    <div className="setting-desc">{t('behaviour.excludedAppsDesc') || 'Pause clipboard capture while these apps are focused'}</div>
                  </div>
                  <div className="shelf-card-bottom">
                    {renderExcludedAppsInput()}
                  </div>
                </div>
              </div>

              {/* Group 4: Application & System */}
              <div className="setting-card grouped-setting-card">
                <div className="grouped-block">
                  <div className="shelf-card-top">
                    <div className="setting-title">{t('behaviour.languageTitle')}</div>
                    <div className="setting-desc">{t('behaviour.languageDesc')}</div>
                  </div>
                  <div className="shelf-card-bottom">
                    <LanguageDropdown />
                  </div>
                </div>

                <div className="setting-inner-divider" />

                <div className="shelf-card-inline">
                  <div className="shelf-card-inline-text">
                    <div className="setting-title">{t('behaviour.launchAtLoginTitle')}</div>
                    <div className="setting-desc">{t('behaviour.launchAtLoginDesc')}</div>
                  </div>
                  <div className="shelf-card-inline-action">
                    <Toggle
                      checked={settings.launchAtLogin}
                      onChange={(v) => {
                        useStore.setState((s) => ({
                          settings: { ...s.settings, launchAtLogin: v }
                        }))
                        void patch({ launchAtLogin: v })
                      }}
                    />
                  </div>
                </div>
              </div>

              {PersistentFooter}
            </motion.div>
          )}

          {/* ── TAB 2: POSITION ── */}
          {activeTab === 'position' && (
            <motion.div
              key="tab-position"
              initial={{ opacity: 0, scale: 0.98, y: 4 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.98, y: -4 }}
              transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
            >
              {/* Group 1: Edge Placement, Alignment & Display */}
              <div className="setting-card grouped-setting-card">
                <div className="grouped-block">
                  <div className="shelf-card-top">
                    <div className="setting-title">{t('position.edgePlacementTitle')}</div>
                    <div className="setting-desc">{t('position.edgePlacementDesc')}</div>
                  </div>
                  <div className="shelf-card-bottom">
                    <div className="placement-3way-wrap">
                      <button
                        type="button"
                        className={`pill ${(edgeTransition?.active ? edgeTransition.to === 'left' : settings.stickPosition === 'left') ? 'active' : ''} ${edgeTransition?.active && edgeTransition.to === 'left' ? 'transitioning' : ''}`}
                        disabled={edgeTransition?.active}
                        onClick={() => { void startEdgeTransition('left') }}
                      >
                        {t('position.leftEdge') || 'Left Edge'}
                      </button>
                      <button
                        type="button"
                        className={`pill ${(edgeTransition?.active ? edgeTransition.to === 'top' : settings.stickPosition === 'top') ? 'active' : ''} ${edgeTransition?.active && edgeTransition.to === 'top' ? 'transitioning' : ''}`}
                        disabled={edgeTransition?.active}
                        onClick={() => { void startEdgeTransition('top') }}
                      >
                        {t('position.topEdge') || 'Top Edge'}
                      </button>
                      <button
                        type="button"
                        className={`pill ${(edgeTransition?.active ? edgeTransition.to === 'right' : settings.stickPosition === 'right') ? 'active' : ''} ${edgeTransition?.active && edgeTransition.to === 'right' ? 'transitioning' : ''}`}
                        disabled={edgeTransition?.active}
                        onClick={() => { void startEdgeTransition('right') }}
                      >
                        {t('position.rightEdge') || 'Right Edge'}
                      </button>
                    </div>
                  </div>
                </div>

                <div className="setting-inner-divider" />

                {(() => {
                  const isTopDock = settings.stickPosition === 'top'
                  const offsetVal = isTopDock ? (settings.horizontalOffset ?? 0.5) : (settings.verticalOffset ?? 0.5)
                  const sliderTitle = isTopDock ? (t('position.horizontalPositionTitle') || 'Horizontal Position') : t('position.verticalPositionTitle')
                  const sliderDesc = isTopDock ? (t('position.horizontalPositionDesc') || 'Adjust horizontal alignment along screen edge') : t('position.verticalPositionDesc')

                  return (
                    <div className="grouped-block">
                      <div className="shelf-card-top">
                        <div className="setting-slider-header">
                          <div>
                            <div className="setting-title">{sliderTitle}</div>
                            <div className="setting-desc">{sliderDesc}</div>
                          </div>
                          <div className="setting-slider-val">
                            {`${Math.round(offsetVal * 100)}%`}
                          </div>
                        </div>
                      </div>
                      <div className="shelf-card-bottom">
                        <div className="setting-slider-wrap">
                          <WakeSlider
                            ariaLabel={sliderTitle}
                            min={0}
                            max={1}
                            step={0.002}
                            bars={28}
                            height={28}
                            restHeight={8}
                            gap={3}
                            value={offsetVal}
                            onStart={() => {
                              void window.edge.setInteractive(true)
                              setSliderActive(true)
                            }}
                            onRelease={(val) => {
                              setSliderActive(false)
                              if (isTopDock) {
                                patch({ horizontalOffset: val })
                              } else {
                                handleSliderRelease(val)
                              }
                            }}
                            onChange={(raw) => {
                              if (isTopDock) {
                                patch({ horizontalOffset: raw })
                              } else {
                                handleSliderInput(raw)
                              }
                            }}
                          />
                          <div className="setting-slider-labels">
                            {[
                              { label: isTopDock ? 'Left' : '0%', val: 0 },
                              { label: 'Center', val: 0.5 },
                              { label: isTopDock ? 'Right' : '100%', val: 1.0 }
                            ].map((pos) => {
                              const active = Math.abs(offsetVal - pos.val) < 0.04
                              return (
                                <button
                                  key={pos.val}
                                  type="button"
                                  className={`slider-label-btn${active ? ' active' : ''}`}
                                  onClick={() => {
                                    if (isTopDock) {
                                      patch({ horizontalOffset: pos.val })
                                    } else {
                                      handleSliderRelease(pos.val)
                                    }
                                  }}
                                >
                                  {pos.label}
                                </button>
                              )
                            })}
                          </div>
                        </div>
                      </div>
                    </div>
                  )
                })()}

                <div className="setting-inner-divider" />

                <div className="grouped-block">
                  <div className="shelf-card-top">
                    <div className="setting-title">{t('position.displayTitle')}</div>
                    <div className="setting-desc">{t('position.displayDesc')}</div>
                  </div>
                  <div className="shelf-card-bottom">
                    <div className="setting-pills">
                      {renderDisplayPills(false)}
                    </div>
                  </div>
                </div>
              </div>

              {/* Group 2: Panel Size */}
              {renderPanelSizeCard()}

              {/* Group 3: Edge Trigger Zone */}
              <div
                className="setting-card grouped-setting-card"
                style={{ opacity: hoverOn ? 1 : 0.45, transition: 'opacity 0.2s ease' }}
              >
                <div className="shelf-card-inline">
                  <div className="shelf-card-inline-text">
                    <div className="setting-title">{t('position.edgeLocationHintTitle')}</div>
                    <div className="setting-desc">{t('position.edgeLocationHintDesc')}</div>
                  </div>
                  <div className="shelf-card-inline-action">
                    <Toggle
                      checked={settings.showEdgeLocationHint ?? false}
                      onChange={(v) => patch({ showEdgeLocationHint: v })}
                    />
                  </div>
                </div>

                <div className="setting-inner-divider" />

                <div className="grouped-block">
                  <div className="shelf-card-top">
                    <div className="setting-title">{t('position.edgeTriggerPositionTitle')}</div>
                    <div className="setting-desc">{t('position.edgeTriggerPositionDesc')}</div>
                  </div>
                  <div className="shelf-card-bottom">
                    <div className="setting-pills">
                      {[
                        { label: (settings.stickPosition === 'top') ? (t('position.left') || 'Left') : t('position.top'), val: 'top' as const },
                        { label: t('position.center'), val: 'center' as const },
                        { label: (settings.stickPosition === 'top') ? (t('position.right') || 'Right') : t('position.bottom'), val: 'bottom' as const }
                      ].map((opt) => (
                        <button
                          key={opt.val}
                          type="button"
                          className={`pill ${(settings.triggerAlignment || 'center') === opt.val ? 'active' : ''}`}
                          onClick={() => {
                            playButtonClickSound()
                            patch({ triggerAlignment: opt.val })
                            useStore.getState().notifyPositionChanged()
                          }}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="setting-inner-divider" />

                <div className="grouped-block">
                  <div className="shelf-card-top">
                    <div className="setting-title">{t('position.hoverAreaSizeTitle')}</div>
                    <div className="setting-desc">{t('position.hoverAreaSizeDesc')}</div>
                  </div>
                  <div className="shelf-card-bottom">
                    <div className="setting-pills">
                      {hoverAreaOptions.map((opt) => (
                        <button
                          key={opt.val}
                          type="button"
                          className={`pill ${Math.abs(settings.hotZoneHeight - opt.val) < 0.08 ? 'active' : ''}`}
                          onClick={() => {
                            playButtonClickSound()
                            patch({ hotZoneHeight: opt.val })
                          }}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="setting-inner-divider" />

                <div className="grouped-block">
                  <div className="shelf-card-top">
                    <div className="setting-slider-header">
                      <div>
                        <div className="setting-title">{t('position.edgeTriggerThicknessTitle')}</div>
                        <div className="setting-desc">{t('position.edgeTriggerThicknessDesc')}</div>
                      </div>
                      <div className="setting-slider-val">
                        {`${settings.hotZoneWidth ?? 3}px`}
                      </div>
                    </div>
                  </div>
                  <div className="shelf-card-bottom">
                    <div className="setting-slider-wrap">
                      <WakeSlider
                        min={1}
                        max={7}
                        step={1}
                        bars={28}
                        height={28}
                        restHeight={8}
                        gap={3}
                        value={settings.hotZoneWidth ?? 3}
                        onStart={() => {
                          void window.edge.setInteractive(true)
                          setSliderActive(true)
                        }}
                        onRelease={(val) => { handleThicknessRelease(val) }}
                        onChange={(val) => { handleThicknessInput(val) }}
                      />
                      <div className="setting-slider-labels">
                        {[
                          { label: 'Min', val: 1 },
                          { label: 'Mid', val: 4 },
                          { label: 'Max', val: 7 }
                        ].map((preset) => {
                          const currentPx = settings.hotZoneWidth ?? 3
                          const active = currentPx === preset.val
                          return (
                            <button
                              key={preset.val}
                              type="button"
                              className={`slider-label-btn${active ? ' active' : ''}`}
                              onClick={() => {
                                if (currentPx !== preset.val) {
                                  handleThicknessRelease(preset.val)
                                }
                              }}
                            >
                              {preset.label}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {PersistentFooter}
            </motion.div>
          )}

          {/* ── TAB 3: APPEARANCE (Glass Material, Theme & Text, Feedback) ── */}
          {activeTab === 'appearance' && (
            <motion.div
              key="tab-appearance"
              initial={{ opacity: 0, scale: 0.98, y: 4 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.98, y: -4 }}
              transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
            >
              {renderLiquidGlassControls('stack')}
              {renderThemeAndTypeCard('stack')}
              {renderFeedbackCard('stack')}
              {PersistentFooter}
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </div>
  )
}

function Toggle({
  checked,
  onChange,
  disabled
}: {
  checked: boolean
  onChange: (v: boolean) => void
  disabled?: boolean
}) {
  const [isHovered, setIsHovered] = useState(false)

  return (
    <button
      type="button"
      className={`setting-toggle${checked ? ' checked' : ''}`}
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
      onClick={() => {
        if (disabled) return
        playToggleSound(!checked)
        onChange(!checked)
      }}
      style={{
        flexShrink: 0,
        width: 36,
        height: 20,
        borderRadius: 999,
        background: disabled
          ? 'rgba(120, 120, 128, 0.12)'
          : checked
          ? '#0a84ff'
          : isHovered
          ? 'rgba(120, 120, 128, 0.26)'
          : 'rgba(120, 120, 128, 0.2)',
        border: 'none',
        position: 'relative',
        cursor: disabled ? 'not-allowed' : 'pointer',
        padding: 0,
        outline: 'none',
        transition: 'background 0.18s ease, opacity 0.18s ease',
        boxShadow: 'none',
        opacity: disabled ? 0.38 : 1
      }}
    >
      <motion.span
        className="toggle-thumb"
        initial={false}
        animate={{
          x: checked ? 19 : 3,
          backgroundColor: '#ffffff'
        }}
        transition={{
          type: 'spring',
          stiffness: 520,
          damping: 32,
          mass: 0.5
        }}
        style={{
          position: 'absolute',
          top: 3,
          left: 0,
          width: 14,
          height: 14,
          borderRadius: '50%',
          boxShadow: '0 1px 2px rgba(20, 22, 40, 0.28), 0 0 0 0.5px rgba(20, 22, 40, 0.06)',
          pointerEvents: 'none'
        }}
      />
    </button>
  )
}

function LanguageDropdown({ direction = 'down', compact = false }: { direction?: 'up' | 'down'; compact?: boolean } = {}) {
  const { language, languages } = useTranslation()
  const patch = useStore((s) => s.patchSettings)
  const [isOpen, setIsOpen] = useState(false)
  const dropdownRef = useRef<HTMLDivElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)

  const getLangLabel = (l: { code: string; name: string; nativeName: string }) =>
    l.code === 'system' || l.nativeName.includes('(') ? l.nativeName : `${l.nativeName} (${l.name})`

  const selectedLang = languages.find((l) => l.code === (language || 'system')) || languages[0]

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setIsOpen(false)
      }
    }
    if (isOpen) {
      window.addEventListener('mousedown', handleClickOutside)
    }
    return () => window.removeEventListener('mousedown', handleClickOutside)
  }, [isOpen])

  useEffect(() => {
    if (isOpen && listRef.current) {
      const activeBtn = listRef.current.querySelector<HTMLButtonElement>('[data-active="true"]')
      if (activeBtn) {
        if (selectedLang.code === 'system') {
          listRef.current.scrollTop = 0
        } else {
          listRef.current.scrollTop = Math.max(0, activeBtn.offsetTop - 4)
        }
      }
    }
  }, [isOpen, selectedLang.code])

  return (
    <div ref={dropdownRef} style={{ position: 'relative', width: '100%' }}>
      <button
        type="button"
        className="language-dropdown-trigger"
        onClick={() => {
          playButtonClickSound()
          setIsOpen(!isOpen)
        }}
        style={{
          width: '100%',
          height: compact ? 28 : 'auto',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          background: isOpen ? 'rgba(255, 255, 255, 0.72)' : 'rgba(255, 255, 255, 0.52)',
          color: '#1d1d1f',
          border: isOpen ? '1px solid rgba(255, 255, 255, 0.9)' : '1px solid rgba(255, 255, 255, 0.62)',
          borderRadius: compact ? 8 : 10,
          padding: compact ? '0 10px' : '8px 12px',
          fontSize: compact ? 11.5 : 12.5,
          fontWeight: 500,
          outline: 'none',
          cursor: 'pointer',
          boxShadow: '0 1px 2px rgba(20, 22, 40, 0.05)',
          transition: 'all 0.15s ease'
        }}
      >
        <span>{getLangLabel(selectedLang)}</span>
        <motion.span
          animate={{ rotate: isOpen ? 180 : 0 }}
          transition={{ duration: 0.2 }}
          style={{ display: 'flex', alignItems: 'center', color: 'rgba(60, 60, 67, 0.6)' }}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="m6 9 6 6 6-6"/>
          </svg>
        </motion.span>
      </button>

      <AnimatePresence>
        {isOpen && (
          <motion.div
            ref={listRef}
            initial={{ opacity: 0, y: direction === 'up' ? -6 : 6, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: direction === 'up' ? -6 : 6, scale: 0.98 }}
            transition={{ duration: 0.15, ease: 'easeOut' }}
            style={{
              position: 'absolute',
              top: direction === 'up' ? 'auto' : 'calc(100% + 6px)',
              bottom: direction === 'up' ? 'calc(100% + 5px)' : 'auto',
              left: 0,
              right: 0,
              maxHeight: direction === 'up' ? (compact ? 88 : 140) : 180,
              overflowY: 'auto',
              background: 'rgba(255, 255, 255, 0.97)',
              border: '1px solid rgba(255, 255, 255, 0.8)',
              borderRadius: 10,
              padding: '4px',
              boxShadow: '0 0 0 1px rgba(20, 22, 40, 0.05), 0 16px 40px rgba(20, 22, 40, 0.14), inset 0 1px 0 rgba(255, 255, 255, 1)',
              zIndex: 100,
              scrollbarWidth: 'none'
            }}
          >
            {languages.map((lang) => {
              const active = lang.code === (language || 'system')
              return (
                <button
                  key={lang.code}
                  type="button"
                  data-active={active ? 'true' : undefined}
                  onClick={() => {
                    playButtonClickSound()
                    patch({ language: lang.code })
                    setIsOpen(false)
                  }}
                  style={{
                    width: '100%',
                    textAlign: 'left',
                    padding: '6px 10px',
                    borderRadius: 7,
                    border: 'none',
                    background: active ? 'rgba(10, 132, 255, 0.12)' : 'transparent',
                    color: active ? '#0a84ff' : '#1d1d1f',
                    fontWeight: active ? 600 : 500,
                    fontSize: 12,
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between'
                  }}
                >
                  <span>{getLangLabel(lang)}</span>
                </button>
              )
            })}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
