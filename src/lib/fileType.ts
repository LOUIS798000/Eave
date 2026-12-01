/**
 * File-type awareness for non-image files.
 *
 * Maps a file path (by extension) to a stable category used for icon tinting,
 * labels, and kind badges. Kept dependency-free: one small lookup table plus a
 * tinted-file-icon renderer, no per-format rendering libs.
 */

import {
  extOf,
  resolveFileKind,
  resolveFileKindByExt,
  type FileKind
} from '../../shared/fileKind'
import { t } from '../i18n'

export { extOf, type FileKind }

export interface FileKindInfo {
  kind: FileKind
  /** Short human label, e.g. "PDF", "Word". */
  label: string
  /** Hex color used to tint the file icon / badge. */
  color: string
}

const KIND_INFO: Record<FileKind, FileKindInfo> = {
  pdf: { kind: 'pdf', label: 'PDF', color: '#EF4444' },
  word: { kind: 'word', label: 'Word', color: '#3B9CFF' },
  excel: { kind: 'excel', label: 'Excel', color: '#10B981' },
  powerpoint: { kind: 'powerpoint', label: 'Slides', color: '#FF6B35' },
  archive: { kind: 'archive', label: 'Archive', color: '#F59E0B' },
  text: { kind: 'text', label: 'Text', color: '#94A3B8' },
  code: { kind: 'code', label: 'Code', color: '#818CF8' },
  audio: { kind: 'audio', label: 'Audio', color: '#F43F5E' },
  video: { kind: 'video', label: 'Video', color: '#A855F7' },
  image: { kind: 'image', label: 'Image', color: '#06B6D4' },
  executable: { kind: 'executable', label: 'Installer', color: '#F59E0B' },
  folder: { kind: 'folder', label: 'Folder', color: '#FFDA44' },
  file: { kind: 'file', label: 'File', color: '#CBD5E1' }
}

const KEY_MAP: Record<FileKind, string> = {
  pdf: 'fileKinds.pdf',
  word: 'fileKinds.word',
  excel: 'fileKinds.excel',
  powerpoint: 'fileKinds.powerpoint',
  archive: 'fileKinds.archive',
  text: 'fileKinds.text',
  code: 'fileKinds.code',
  audio: 'fileKinds.audio',
  video: 'fileKinds.video',
  image: 'fileKinds.image',
  executable: 'fileKinds.executable',
  folder: 'fileKinds.folder',
  file: 'fileKinds.file'
}

function translateKind(key: string, fallback: string): string {
  const val = t(key)
  if (!val || val.startsWith('fileKinds.') || val === key) return fallback
  return val
}

/** Resolve a file path to its display metadata (kind / label / color). */
export function getFileKind(path: string, isDirectory?: boolean): FileKindInfo {
  const kind = resolveFileKind(path, isDirectory)
  const base = KIND_INFO[kind]
  return {
    ...base,
    label: translateKind(KEY_MAP[kind], base.label)
  }
}

/** Resolve from an already-extracted extension string. */
export function getFileKindByExt(ext: string, isDirectory?: boolean): FileKindInfo {
  const kind = resolveFileKindByExt(ext, isDirectory)
  const base = KIND_INFO[kind]
  return {
    ...base,
    label: translateKind(KEY_MAP[kind], base.label)
  }
}

/**
 * edgelocal:// URL for a file-kind folder icon (PNG, see resources/file-icons).
 * Same hardcoded-scheme convention as the emoji catalog (`edgelocal://emoji/…`).
 */
export function fileIconUrl(kind: FileKind): string {
  return `edgelocal://icon/${kind}.png`
}
