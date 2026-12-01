/**
 * useFilteredItems — derives the visible, grouped item list from raw state.
 *
 * Split into Pinned (favorites) and Recent (everything else), then apply the
 * search query (combining instant local matching with main-process full-text
 * matching for >300-char payloads, plus image filenames & file paths).
 */
import { useMemo } from 'react'
import { useStore } from '../store/appStore'
import type { ClipboardItemDto, TypeFilter } from '../../shared/types'
import { basename, isImagePath } from '../lib/format'
import { parseColor } from '../lib/colorUtils'

function matches(it: ClipboardItemDto, needle: string, fullTextMatchSet: Set<string> | null): boolean {
  if (!needle) return true
  if (fullTextMatchSet && fullTextMatchSet.has(it.id)) return true
  switch (it.data.kind) {
    case 'text':
      return it.data.text.toLowerCase().includes(needle)
    case 'files':
      return it.data.paths.some((p) => basename(p).toLowerCase().includes(needle) || p.toLowerCase().includes(needle))
    case 'image':
      return Boolean(it.data.fileName && it.data.fileName.toLowerCase().includes(needle))
    case 'image-collection':
      return it.data.images.some((img) => Boolean(img.fileName && img.fileName.toLowerCase().includes(needle)))
  }
}

/**
 * Explorer-copied photos are stored as `files` but belong in Images, not Files.
 * Mixed stacks (photo + PDF) stay in Files only.
 */
export function isImageOnlyFileItem(it: ClipboardItemDto): boolean {
  if (it.data.kind !== 'files') return false
  const paths = it.data.paths
  if (paths.length === 0) return false
  if (it.data.entries?.some((en) => en.isDirectory)) return false
  return paths.every((p) => isImagePath(p))
}

export function itemMatchesTypeFilter(it: ClipboardItemDto, filter: TypeFilter): boolean {
  if (filter === 'all') return true
  switch (filter) {
    case 'text':
      return it.data.kind === 'text' && !it.data.isUrl && !it.data.isColor && !parseColor(it.data.text)
    case 'links':
      return it.data.kind === 'text' && !!it.data.isUrl
    case 'images':
      if (it.data.kind === 'image' || it.data.kind === 'image-collection') return true
      return isImageOnlyFileItem(it)
    case 'files':
      return it.data.kind === 'files' && !isImageOnlyFileItem(it)
    case 'colors':
      return it.data.kind === 'text' && (!!it.data.isColor || !!parseColor(it.data.text))
  }
}

export interface GroupedItems {
  pinned: ClipboardItemDto[]
  recent: ClipboardItemDto[]
}

export function useFilteredItems(): GroupedItems {
  const items = useStore((s) => s.items)
  const query = useStore((s) => s.query)
  const searchMatchIds = useStore((s) => s.searchMatchIds)
  const typeFilter = useStore((s) => s.typeFilter)
  const tutorialStep = useStore((s) => s.tutorialStep)

  return useMemo(() => {
    const pinned: ClipboardItemDto[] = []
    const recent: ClipboardItemDto[] = []
    const needle = query.trim().toLowerCase()
    const fullTextMatchSet = needle && searchMatchIds ? new Set(searchMatchIds) : null

    for (const it of items) {
      if (tutorialStep > 0) {
        let keep = true
        switch (tutorialStep) {
          case 1:
            keep = it.id === 'onboarding-welcome'
            break
          case 2:
            keep = false
            break
          case 3:
            keep = it.id === 'onboarding-image' || !it.id.startsWith('onboarding-')
            break
          case 4:
            keep = it.id === 'onboarding-files'
            break
          default:
            keep = true
        }
        if (!keep) continue
      }
      if (needle && !matches(it, needle, fullTextMatchSet)) continue
      if (typeFilter !== 'all' && !itemMatchesTypeFilter(it, typeFilter)) continue
      ;(it.pinned ? pinned : recent).push(it)
    }
    return { pinned, recent }
  }, [items, query, searchMatchIds, typeFilter, tutorialStep])
}
