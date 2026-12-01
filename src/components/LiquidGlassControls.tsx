/**
 * LiquidGlassControls — unified Glass Material control surface that cleanly
 * separates optical Liquid Glass ("液态玻璃") and classic Frosted ("毛玻璃").
 *
 * Design principles:
 *   - Top-level material switch (`Liquid Glass` | `Frosted`) keeps both glass
 *     engines completely separate and mutually exclusive.
 *   - In `Liquid Glass` mode, fine-grained 8-axis optical sliders stay tucked
 *     behind an expandable "Tune" toggle so Settings stays clean by default,
 *     while dragging any slider previews synchronously at 0ms IPC latency.
 *   - In `Frosted` mode, only classic frost strength (`Off` / `Soft` / `Strong`)
 *     and refresh mode (`Live` / `Snapshot`) appear — zero liquid noise.
 */
import { useEffect, useRef, useState } from 'react'
import {
  DEFAULT_LIQUID_GLASS_PARAMS,
  LIQUID_GLASS_PRESETS,
  LIQUID_GLASS_SPECS,
  matchLiquidGlassPreset,
  type LiquidGlassParamKey,
  type LiquidGlassParams,
  type LiquidGlassPresetId
} from '../../shared/liquidGlass'
import type { GlassStyle } from '../../shared/types'
import { useTranslation } from '../i18n'
import { playButtonClickSound, playDialTickSound } from '../lib/soundEffects'

export interface LiquidGlassControlsProps {
  layout: 'shelf' | 'stack'
  glassStyle: GlassStyle
  frostIntensity: number
  params: LiquidGlassParams
  live: boolean
  onGlassStyleChange: (style: GlassStyle) => void
  onFrostIntensityChange: (intensity: number) => void
  onPreview: (next: LiquidGlassParams) => void
  onCommit: (next: LiquidGlassParams) => void
  onLiveChange: (live: boolean) => void
  onInteractionStart?: () => void
  onInteractionEnd?: () => void
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

function snapValue(value: number, min: number, max: number, step: number): number {
  const clamped = clamp(value, min, max)
  if (step <= 1) return Math.round(clamped)
  const snapped = Math.round((clamped - min) / step) * step + min
  return clamp(Math.round(snapped), min, max)
}

function LiquidParamRow({
  label,
  paramKey,
  value,
  onPreview,
  onCommit,
  onInteractionStart,
  onInteractionEnd
}: {
  label: string
  paramKey: LiquidGlassParamKey
  value: number
  onPreview: (value: number) => void
  onCommit: (value: number) => void
  onInteractionStart?: () => void
  onInteractionEnd?: () => void
}) {
  const spec = LIQUID_GLASS_SPECS[paramKey]
  const { min, max, step, defaultValue } = spec

  const [draft, setDraft] = useState<number | null>(null)
  const [editing, setEditing] = useState(false)
  const [inputText, setInputText] = useState('')
  const draftRef = useRef<number | null>(null)
  const lastSoundRef = useRef<number>(value)
  const trackRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const pointerIdRef = useRef<number | null>(null)
  const holdDelayRef = useRef<number | null>(null)
  const holdIntervalRef = useRef<number | null>(null)
  const holdingRef = useRef(false)
  const editingFocusedRef = useRef(false)

  const displayed = clamp(draft ?? value, min, max)
  const pct = max > min ? ((displayed - min) / (max - min)) * 100 : 0
  const canDecrease = displayed > min
  const canIncrease = displayed < max

  const releaseInputFocus = () => {
    if (!editingFocusedRef.current) return
    editingFocusedRef.current = false
    try {
      void window.edge?.focusWindow?.(false)?.catch?.(() => {})
      void window.edge?.pauseHotkey?.(false)?.catch?.(() => {})
    } catch { /* ignore */ }
    onInteractionEnd?.()
  }

  const clearHoldTimers = () => {
    if (holdDelayRef.current !== null) {
      window.clearTimeout(holdDelayRef.current)
      holdDelayRef.current = null
    }
    if (holdIntervalRef.current !== null) {
      window.clearInterval(holdIntervalRef.current)
      holdIntervalRef.current = null
    }
  }

  useEffect(() => {
    return () => {
      clearHoldTimers()
      releaseInputFocus()
    }
  }, [])

  const applyDraft = (next: number) => {
    const clean = clamp(Math.round(next), min, max)
    if (draftRef.current !== clean) {
      draftRef.current = clean
      setDraft(clean)
      onPreview(clean)
      if (Math.abs(clean - lastSoundRef.current) >= Math.max(step, 5)) {
        lastSoundRef.current = clean
        playDialTickSound()
      }
    }
  }

  const commitDraft = () => {
    const finalVal = draftRef.current
    draftRef.current = null
    setDraft(null)
    if (finalVal !== null) {
      onCommit(finalVal)
    }
  }

  const valueFromClientX = (clientX: number): number => {
    const track = trackRef.current
    if (!track) return displayed
    const rect = track.getBoundingClientRect()
    if (rect.width <= 0) return displayed
    const ratio = clamp((clientX - rect.left) / rect.width, 0, 1)
    return snapValue(min + ratio * (max - min), min, max, step)
  }

  const handleTrackPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || pointerIdRef.current !== null) return
    e.preventDefault()
    pointerIdRef.current = e.pointerId
    try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* ignore */ }
    onInteractionStart?.()
    applyDraft(valueFromClientX(e.clientX))
  }

  const handleTrackPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerId !== pointerIdRef.current) return
    applyDraft(valueFromClientX(e.clientX))
  }

  const handleTrackPointerEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerId !== pointerIdRef.current) return
    pointerIdRef.current = null
    try { e.currentTarget.releasePointerCapture(e.pointerId) } catch { /* ignore */ }
    commitDraft()
    onInteractionEnd?.()
  }

  const handleTrackKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    let next: number | null = null
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') next = displayed - step
    else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') next = displayed + step
    else if (e.key === 'PageDown') next = displayed - step * 4
    else if (e.key === 'PageUp') next = displayed + step * 4
    else if (e.key === 'Home') next = min
    else if (e.key === 'End') next = max
    if (next === null) return
    e.preventDefault()
    const clean = clamp(Math.round(next), min, max)
    if (clean !== value) {
      playDialTickSound()
      onCommit(clean)
    }
  }

  const startStepHold = (dir: -1 | 1, e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    holdingRef.current = true
    const delta = dir * (e.shiftKey ? step * 3 : step)
    try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* ignore */ }
    onInteractionStart?.()
    const first = clamp(value + delta, min, max)
    draftRef.current = first
    setDraft(first)
    onPreview(first)
    playDialTickSound()

    clearHoldTimers()
    holdDelayRef.current = window.setTimeout(() => {
      holdIntervalRef.current = window.setInterval(() => {
        const cur = draftRef.current ?? value
        const next = clamp(cur + delta, min, max)
        if (next === cur) {
          clearHoldTimers()
          return
        }
        draftRef.current = next
        setDraft(next)
        onPreview(next)
        playDialTickSound()
      }, 65)
    }, 320)
  }

  const endStepHold = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (!holdingRef.current) return
    holdingRef.current = false
    clearHoldTimers()
    try { e.currentTarget.releasePointerCapture(e.pointerId) } catch { /* ignore */ }
    commitDraft()
    onInteractionEnd?.()
  }

  const handleKeyboardStepClick = (dir: -1 | 1, e: React.MouseEvent<HTMLButtonElement>) => {
    if (e.detail !== 0) return
    const delta = dir * (e.shiftKey ? step * 3 : step)
    const next = clamp(value + delta, min, max)
    if (next !== value) {
      playDialTickSound()
      onCommit(next)
    }
  }

  const beginEdit = () => {
    setInputText(String(displayed))
    setEditing(true)
    editingFocusedRef.current = true
    onInteractionStart?.()
    try {
      void window.edge?.focusWindow?.(true)?.catch?.(() => {})
      void window.edge?.pauseHotkey?.(true)?.catch?.(() => {})
    } catch { /* ignore */ }
    requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
  }

  const finishEdit = (commit: boolean) => {
    setEditing(false)
    if (commit) {
      const parsed = Number.parseInt(inputText.trim(), 10)
      if (Number.isFinite(parsed)) {
        const clamped = clamp(parsed, min, max)
        if (clamped !== value) {
          playButtonClickSound()
          onCommit(clamped)
        }
      }
    }
    releaseInputFocus()
  }

  return (
    <div className="panel-size-row liquid-param-row">
      <div className="panel-size-label liquid-param-label">
        <span
          className="panel-size-label-text"
          title={`${label} (${defaultValue}%)`}
          onDoubleClick={() => {
            if (value !== defaultValue) {
              playButtonClickSound()
              onCommit(defaultValue)
            }
          }}
        >
          {label}
        </span>
        {editing ? (
          <input
            ref={inputRef}
            type="text"
            inputMode="numeric"
            className="panel-size-value-input"
            aria-label={label}
            value={inputText}
            onChange={(e) => setInputText(e.target.value.replace(/[^0-9]/g, '').slice(0, 3))}
            onBlur={() => finishEdit(true)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                e.stopPropagation()
                finishEdit(true)
              } else if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                finishEdit(false)
              }
            }}
          />
        ) : (
          <button
            type="button"
            className="panel-size-value panel-size-value-btn"
            onClick={beginEdit}
            title={`${min}–${max}%`}
          >
            {displayed}
            <span className="panel-size-unit">%</span>
          </button>
        )}
      </div>
      <div className="panel-size-stepper liquid-param-stepper">
        <button
          type="button"
          className="panel-size-step"
          aria-label={`${label} -`}
          disabled={!canDecrease}
          onPointerDown={(e) => startStepHold(-1, e)}
          onPointerUp={endStepHold}
          onPointerCancel={endStepHold}
          onLostPointerCapture={endStepHold}
          onClick={(e) => handleKeyboardStepClick(-1, e)}
        >
          <svg width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
            <path d="M2.5 6h7" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
          </svg>
        </button>
        <div
          ref={trackRef}
          className={`panel-size-gauge${draft !== null ? ' is-dragging' : ''}`}
          role="slider"
          tabIndex={0}
          aria-label={label}
          aria-valuemin={min}
          aria-valuemax={max}
          aria-valuenow={displayed}
          aria-valuetext={`${displayed}%`}
          onPointerDown={handleTrackPointerDown}
          onPointerMove={handleTrackPointerMove}
          onPointerUp={handleTrackPointerEnd}
          onPointerCancel={handleTrackPointerEnd}
          onLostPointerCapture={handleTrackPointerEnd}
          onKeyDown={handleTrackKeyDown}
        >
          <span className="panel-size-gauge-track">
            <span className="panel-size-gauge-fill" style={{ width: `${pct}%` }}>
              <span className="panel-size-gauge-knob" />
            </span>
          </span>
        </div>
        <button
          type="button"
          className="panel-size-step"
          aria-label={`${label} +`}
          disabled={!canIncrease}
          onPointerDown={(e) => startStepHold(1, e)}
          onPointerUp={endStepHold}
          onPointerCancel={endStepHold}
          onLostPointerCapture={endStepHold}
          onClick={(e) => handleKeyboardStepClick(1, e)}
        >
          <svg width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
            <path d="M6 2.5v7M2.5 6h7" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
          </svg>
        </button>
      </div>
    </div>
  )
}

export function LiquidGlassControls({
  layout,
  glassStyle,
  frostIntensity,
  params,
  live,
  onGlassStyleChange,
  onFrostIntensityChange,
  onPreview,
  onCommit,
  onLiveChange,
  onInteractionStart,
  onInteractionEnd
}: LiquidGlassControlsProps) {
  const { t } = useTranslation()
  const [tuningOpen, setTuningOpen] = useState(false)

  const isLiquid = glassStyle === 'liquid'
  const activePreset = matchLiquidGlassPreset(params)
  const isDefault = activePreset === 'default'
  const frostEnabled = frostIntensity > 0

  const materialItems: Array<{ id: GlassStyle; label: string }> = [
    { id: 'liquid', label: t('appearance.glassStyleLiquid') || 'Liquid Glass' },
    { id: 'frosted', label: t('appearance.glassStyleFrosted') || 'Frosted' }
  ]

  const presetItems: Array<{ id: LiquidGlassPresetId; label: string }> = [
    { id: 'clear', label: t('appearance.liquidPresetClear') || 'Clear' },
    { id: 'default', label: t('appearance.liquidPresetDefault') || 'Default' },
    { id: 'soft', label: t('appearance.liquidPresetSoft') || 'Soft' },
    { id: 'vivid', label: t('appearance.liquidPresetVivid') || 'Vivid' }
  ]

  const frostStrengthItems: Array<{ label: string; val: number }> = [
    { label: t('appearance.frostOff') || 'Off', val: 0 },
    { label: t('appearance.frostSoft') || 'Soft', val: 0.5 },
    { label: t('appearance.frostStrong') || 'Strong', val: 1 }
  ]

  const refreshItems = [
    { label: t('appearance.frostLive') || 'Live', live: true },
    { label: t('appearance.frostStill') || 'Snapshot', live: false }
  ]

  const updateOnePreview = (key: LiquidGlassParamKey, val: number) => {
    onPreview({ ...params, [key]: val })
  }
  const updateOneCommit = (key: LiquidGlassParamKey, val: number) => {
    onCommit({ ...params, [key]: val })
  }

  const handleReset = () => {
    playButtonClickSound()
    onCommit({ ...DEFAULT_LIQUID_GLASS_PARAMS })
  }

  const resetBtn = (
    <button
      type="button"
      className="panel-size-reset liquid-reset-btn"
      onClick={handleReset}
      disabled={isDefault}
      title={t('appearance.liquidReset') || 'Reset Liquid Glass'}
      aria-label={t('appearance.liquidReset') || 'Reset Liquid Glass'}
    >
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
        <path d="M4.5 4.5v4.2h4.2" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
  )

  const tuneToggleBtn = (
    <button
      type="button"
      className={`liquid-tune-btn${tuningOpen ? ' active' : ''}`}
      aria-expanded={tuningOpen}
      onClick={() => {
        playButtonClickSound()
        setTuningOpen((v) => !v)
      }}
      title={tuningOpen ? (t('appearance.liquidTuneCollapse') || 'Hide fine-tuning') : (t('appearance.liquidTuneExpand') || 'Fine-tune optical parameters')}
    >
      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" aria-hidden="true">
        <line x1="4" y1="7" x2="20" y2="7" />
        <circle cx="9" cy="7" r="2.2" fill="currentColor" stroke="none" />
        <line x1="4" y1="17" x2="20" y2="17" />
        <circle cx="15" cy="17" r="2.2" fill="currentColor" stroke="none" />
      </svg>
      <span>{tuningOpen ? (t('appearance.liquidTuneDone') || 'Done') : (t('appearance.liquidTune') || 'Tune')}</span>
    </button>
  )

  const renderRow = (key: LiquidGlassParamKey, label: string) => (
    <LiquidParamRow
      key={key}
      label={label}
      paramKey={key}
      value={params[key]}
      onPreview={(v) => updateOnePreview(key, v)}
      onCommit={(v) => updateOneCommit(key, v)}
      onInteractionStart={onInteractionStart}
      onInteractionEnd={onInteractionEnd}
    />
  )

  const paramGroups: Array<{
    title: string
    rows: Array<{ key: LiquidGlassParamKey; label: string }>
  }> = [
    {
      title: t('appearance.liquidGroupClarity') || 'Blur & Mist',
      rows: [
        { key: 'blur', label: t('appearance.liquidBlur') || 'Blur' },
        { key: 'tint', label: t('appearance.liquidTint') || 'Mist' }
      ]
    },
    {
      title: t('appearance.liquidGroupOptics') || 'Refraction & Bevel',
      rows: [
        { key: 'refraction', label: t('appearance.liquidRefraction') || 'Refraction' },
        { key: 'bevel', label: t('appearance.liquidBevel') || 'Bevel' }
      ]
    },
    {
      title: t('appearance.liquidGroupLighting') || 'Prism & Rim',
      rows: [
        { key: 'dispersion', label: t('appearance.liquidDispersion') || 'Dispersion' },
        { key: 'highlight', label: t('appearance.liquidHighlight') || 'Highlight' }
      ]
    },
    {
      title: t('appearance.liquidGroupSurface') || 'Color & Cards',
      rows: [
        { key: 'saturation', label: t('appearance.liquidSaturation') || 'Vibrancy' },
        { key: 'cardOpacity', label: t('appearance.liquidCardOpacity') || 'Cards' }
      ]
    }
  ]

  const isFrostValActive = (val: number) =>
    val === 0 ? frostIntensity <= 0.05 : Math.abs(frostIntensity - val) < 0.25

  if (layout === 'shelf') {
    return (
      <>
        <div className={`settings-shelf-card glass-material-card liquid-mode-card appearance-col${isLiquid ? '' : ' is-frosted'}`}>
          <div className="shelf-card-top">
            <div className="glass-card-head">
              <div className="setting-pills glass-material-switch">
                {materialItems.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`pill ${glassStyle === item.id ? 'active' : ''}`}
                    onClick={() => {
                      if (glassStyle === item.id) return
                      playButtonClickSound()
                      if (item.id === 'frosted') setTuningOpen(false)
                      onGlassStyleChange(item.id)
                    }}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              <div
                className="setting-pills glass-refresh-switch"
                style={{ opacity: isLiquid || frostEnabled ? 1 : 0.45 }}
              >
                {refreshItems.map((opt) => (
                  <button
                    key={opt.label}
                    type="button"
                    className={`pill ${live === opt.live ? 'active' : ''}`}
                    disabled={!isLiquid && !frostEnabled}
                    title={opt.live ? t('appearance.frostLiveDesc') : undefined}
                    onClick={() => {
                      playButtonClickSound()
                      onLiveChange(opt.live)
                    }}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="setting-desc">
              {isLiquid
                ? (t('appearance.liquidGlassDesc') || 'Real-time optical refraction, prism dispersion, and rim light')
                : (t('appearance.frostDesc') || 'Classic matte translucent frosted glass behind the panel')}
            </div>
          </div>

          <div className="shelf-card-bottom">
            {isLiquid ? (
              <div className="liquid-preset-bar">
                <div className="setting-pills">
                  {presetItems.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      className={`pill ${activePreset === preset.id ? 'active' : ''}`}
                      onClick={() => {
                        playButtonClickSound()
                        onCommit({ ...LIQUID_GLASS_PRESETS[preset.id] })
                      }}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
                {tuneToggleBtn}
                {resetBtn}
              </div>
            ) : (
              <div className="glass-frost-row">
                <span className="compact-field-label">{t('appearance.frostStrengthLabel') || 'Strength'}</span>
                <div className="setting-pills">
                  {frostStrengthItems.map((opt) => (
                    <button
                      key={opt.val}
                      type="button"
                      className={`pill ${isFrostValActive(opt.val) ? 'active' : ''}`}
                      onClick={() => {
                        playButtonClickSound()
                        onFrostIntensityChange(opt.val)
                      }}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>

        {isLiquid && tuningOpen && paramGroups.map((group) => (
          <div key={group.title} className="settings-shelf-card liquid-params-card appearance-col">
            <div className="shelf-card-top">
              <div className="setting-title">{group.title}</div>
            </div>
            <div className="shelf-card-bottom">
              <div className="panel-size-controls liquid-params-controls">
                {group.rows.map((row) => renderRow(row.key, row.label))}
              </div>
            </div>
          </div>
        ))}
      </>
    )
  }

  return (
    <div className="setting-card glass-material-stack-card liquid-glass-stack-card">
      <div className="shelf-card-top">
        <div className="liquid-card-title-row">
          <div>
            <div className="setting-title">{t('appearance.glassStyleTitle') || 'Glass Material'}</div>
            <div className="setting-desc">
              {isLiquid
                ? (t('appearance.liquidGlassDesc') || 'Real-time optical refraction, prism dispersion, and rim light')
                : (t('appearance.frostDesc') || 'Classic matte translucent frosted glass behind the panel')}
            </div>
          </div>
          {isLiquid && resetBtn}
        </div>
      </div>

      <div className="shelf-card-bottom">
        {/* Top-level material switch: cleanly separates Liquid Glass and Frosted */}
        <div className="setting-pills glass-material-switch">
          {materialItems.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`pill ${glassStyle === item.id ? 'active' : ''}`}
              onClick={() => {
                if (glassStyle === item.id) return
                playButtonClickSound()
                if (item.id === 'frosted') setTuningOpen(false)
                onGlassStyleChange(item.id)
              }}
            >
              {item.label}
            </button>
          ))}
        </div>

        {isLiquid ? (
          <>
            <div className="setting-pills">
              {presetItems.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className={`pill ${activePreset === preset.id ? 'active' : ''}`}
                  onClick={() => {
                    playButtonClickSound()
                    onCommit({ ...LIQUID_GLASS_PRESETS[preset.id] })
                  }}
                >
                  {preset.label}
                </button>
              ))}
            </div>

            <div className="liquid-stack-actions">
              <div className="setting-pills glass-refresh-switch">
                {refreshItems.map((opt) => (
                  <button
                    key={opt.label}
                    type="button"
                    className={`pill ${live === opt.live ? 'active' : ''}`}
                    title={opt.live ? t('appearance.frostLiveDesc') : undefined}
                    onClick={() => {
                      playButtonClickSound()
                      onLiveChange(opt.live)
                    }}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              {tuneToggleBtn}
            </div>

            {tuningOpen && (
              <>
                <div className="liquid-stack-divider" />
                <div className="panel-size-controls liquid-params-controls">
                  {paramGroups.flatMap((g) => g.rows).map((row) => renderRow(row.key, row.label))}
                </div>
              </>
            )}
          </>
        ) : (
          <>
            <div className="setting-pills">
              {frostStrengthItems.map((opt) => (
                <button
                  key={opt.val}
                  type="button"
                  className={`pill ${isFrostValActive(opt.val) ? 'active' : ''}`}
                  onClick={() => {
                    playButtonClickSound()
                    onFrostIntensityChange(opt.val)
                  }}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <div className="setting-pills" style={{ opacity: frostEnabled ? 1 : 0.45 }}>
              {refreshItems.map((opt) => (
                <button
                  key={opt.label}
                  type="button"
                  className={`pill ${live === opt.live ? 'active' : ''}`}
                  disabled={!frostEnabled}
                  title={opt.live ? t('appearance.frostLiveDesc') : undefined}
                  onClick={() => {
                    playButtonClickSound()
                    onLiveChange(opt.live)
                  }}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  )
}

export default LiquidGlassControls
