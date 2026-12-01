/**
 * PanelSizeControls — interactive width/height controls for the panel window.
 *
 * Supports four smooth ways to adjust dimensions without the window jumping
 * away from under the cursor:
 *   1. Drag or click directly on the slider track (live preview while dragging,
 *      commits the native window resize once on release).
 *   2. Click or press-and-hold the −/+ buttons (Shift+click jumps 5× step).
 *   3. Click the pixel readout to type an exact pixel number directly.
 *   4. One-click shape presets (Small / Medium / Large) and Reset — kept
 *      accessible even in compact top-dock heights.
 */
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from '../i18n'
import { playButtonClickSound, playDialTickSound } from '../lib/soundEffects'

export interface PanelSizePreset {
  label: string
  width: number
  height: number
}

export interface PanelSizeControlsProps {
  width: number
  height: number
  widthMin: number
  widthMax: number
  heightMin: number
  heightMax: number
  widthStep?: number
  heightStep?: number
  presets: PanelSizePreset[]
  onWidthChange: (value: number) => void
  onHeightChange: (value: number) => void
  onPreset: (width: number, height: number) => void
  onReset: () => void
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

function SizeRow({
  label,
  value,
  min,
  max,
  step,
  onChange,
  onInteractionStart,
  onInteractionEnd
}: {
  label: string
  value: number
  min: number
  max: number
  step: number
  onChange: (value: number) => void
  onInteractionStart?: () => void
  onInteractionEnd?: () => void
}) {
  const [draft, setDraft] = useState<number | null>(null)
  const [editing, setEditing] = useState(false)
  const [inputText, setInputText] = useState('')
  const draftRef = useRef<number | null>(null)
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

  const updateDraft = (next: number) => {
    const clean = clamp(Math.round(next), min, max)
    if (draftRef.current !== clean) {
      draftRef.current = clean
      setDraft(clean)
      playDialTickSound()
    }
  }

  const commitDraft = () => {
    const finalVal = draftRef.current
    draftRef.current = null
    setDraft(null)
    if (finalVal !== null && finalVal !== value) {
      onChange(finalVal)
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

  // ── Track drag/click ──
  const handleTrackPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || pointerIdRef.current !== null) return
    e.preventDefault()
    pointerIdRef.current = e.pointerId
    try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* ignore */ }
    onInteractionStart?.()
    updateDraft(valueFromClientX(e.clientX))
  }

  const handleTrackPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerId !== pointerIdRef.current) return
    updateDraft(valueFromClientX(e.clientX))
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
    else if (e.key === 'PageDown') next = displayed - step * 5
    else if (e.key === 'PageUp') next = displayed + step * 5
    else if (e.key === 'Home') next = min
    else if (e.key === 'End') next = max
    if (next === null) return
    e.preventDefault()
    const clean = clamp(Math.round(next), min, max)
    if (clean !== value) {
      playDialTickSound()
      onChange(clean)
    }
  }

  // ── − / + press-and-hold stepper ──
  const startStepHold = (dir: -1 | 1, e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    holdingRef.current = true
    const delta = dir * (e.shiftKey ? step * 5 : step)
    try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* ignore */ }
    onInteractionStart?.()
    draftRef.current = clamp(value + delta, min, max)
    setDraft(draftRef.current)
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
    // Pointer interactions already handled via pointerdown/pointerup above.
    if (e.detail !== 0) return
    const delta = dir * (e.shiftKey ? step * 5 : step)
    const next = clamp(value + delta, min, max)
    if (next !== value) {
      playDialTickSound()
      onChange(next)
    }
  }

  // ── Inline numeric pixel editor ──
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
          onChange(clamped)
        }
      }
    }
    releaseInputFocus()
  }

  return (
    <div className="panel-size-row">
      <div className="panel-size-label">
        <span className="panel-size-label-text">{label}</span>
        {editing ? (
          <input
            ref={inputRef}
            type="text"
            inputMode="numeric"
            className="panel-size-value-input"
            aria-label={label}
            value={inputText}
            onChange={(e) => setInputText(e.target.value.replace(/[^0-9]/g, '').slice(0, 4))}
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
            title={`${min}–${max} px`}
          >
            {displayed}
            <span className="panel-size-unit">px</span>
          </button>
        )}
      </div>
      <div className="panel-size-stepper">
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
          aria-valuetext={`${displayed} px`}
          onPointerDown={handleTrackPointerDown}
          onPointerMove={handleTrackPointerMove}
          onPointerUp={handleTrackPointerEnd}
          onPointerCancel={handleTrackPointerEnd}
          onLostPointerCapture={handleTrackPointerEnd}
          onKeyDown={handleTrackKeyDown}
        >
          <span className="panel-size-gauge-track">
            <span
              className="panel-size-gauge-fill"
              style={{ width: `${pct}%` }}
            >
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

export function PanelSizeControls({
  width,
  height,
  widthMin,
  widthMax,
  heightMin,
  heightMax,
  widthStep = 10,
  heightStep = 10,
  presets,
  onWidthChange,
  onHeightChange,
  onPreset,
  onReset,
  onInteractionStart,
  onInteractionEnd
}: PanelSizeControlsProps) {
  const { t } = useTranslation()
  const safeWidth = clamp(width, widthMin, widthMax)
  const safeHeight = clamp(height, heightMin, heightMax)

  return (
    <div className="panel-size-controls">
      <SizeRow
        label={t('position.widthLabel') || 'Width'}
        value={safeWidth}
        min={widthMin}
        max={widthMax}
        step={widthStep}
        onChange={onWidthChange}
        onInteractionStart={onInteractionStart}
        onInteractionEnd={onInteractionEnd}
      />
      <SizeRow
        label={t('position.heightLabel') || 'Height'}
        value={safeHeight}
        min={heightMin}
        max={heightMax}
        step={heightStep}
        onChange={onHeightChange}
        onInteractionStart={onInteractionStart}
        onInteractionEnd={onInteractionEnd}
      />
      <div className="panel-size-presets">
        <div className="panel-size-preset-track" role="group" aria-label={t('position.panelSizeTitle') || 'Panel size'}>
          {presets.map((preset) => {
            const active = Math.abs(safeWidth - clamp(preset.width, widthMin, widthMax)) <= 6 &&
              Math.abs(safeHeight - clamp(preset.height, heightMin, heightMax)) <= 6
            return (
              <button
                key={preset.label}
                type="button"
                className={`panel-size-preset${active ? ' active' : ''}`}
                onClick={() => {
                  playButtonClickSound()
                  onPreset(
                    clamp(preset.width, widthMin, widthMax),
                    clamp(preset.height, heightMin, heightMax)
                  )
                }}
              >
                {preset.label}
              </button>
            )
          })}
        </div>
        <button
          type="button"
          className="panel-size-reset"
          onClick={() => {
            playButtonClickSound()
            onReset()
          }}
          title={t('position.sizeReset') || 'Reset'}
          aria-label={t('position.sizeReset') || 'Reset'}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
            <path d="M4.5 4.5v4.2h4.2" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      </div>
    </div>
  )
}

export default PanelSizeControls
