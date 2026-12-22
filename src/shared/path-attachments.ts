/**
 * Pure helpers for composer file/folder/audio path attachments: MIME detection, prompt path
 * formatting, and audio duration formatting. Shared across main and renderer.
 */

const AUDIO_MIME_BY_EXT: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/opus',
  '.flac': 'audio/flac',
  '.weba': 'audio/webm',
}

/** Returns an audio MIME type if `mimeType` or `name`'s extension identifies an audio file. */
export function audioMimeType(name: string, mimeType?: string): string | null {
  if (mimeType?.startsWith('audio/')) return mimeType
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return null
  return AUDIO_MIME_BY_EXT[name.slice(dot).toLowerCase()] ?? null
}

/** Formats a local path for a prompt; wraps in double quotes only when it contains whitespace or quotes. */
export function formatPathForPrompt(filePath: string): string {
  if (!/[\s"]/.test(filePath)) return filePath
  return `"${filePath.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/**
 * Combines the composer's written prompt with attached local file/folder paths sent under the
 * hood so any agent can read them directly with its own tools.
 */
export function appendPathsToPrompt(text: string, paths: readonly string[]): string {
  const formatted = paths
    .map((path) => path.trim())
    .filter(Boolean)
    .map(formatPathForPrompt)
  if (formatted.length === 0) return text
  const block = formatted.join('\n')
  const trimmed = text.trim()
  return trimmed ? `${trimmed}\n\n${block}` : block
}

/**
 * Expands `[File N]` markers in `text` to the corresponding formatted local path for the agent,
 * and appends any attached file paths not referenced inline so nothing attached is ever dropped.
 */
export function expandFileRefs(text: string, files: readonly { path: string }[]): string {
  if (files.length === 0) return text
  const referenced = new Set<number>()
  const expanded = text.replace(/\[File (\d+)\]/g, (match, digits: string) => {
    const index = Number(digits) - 1
    const file = files[index]
    if (!file) return match
    referenced.add(index)
    return formatPathForPrompt(file.path)
  })
  const trailing = files.filter((_, i) => !referenced.has(i)).map((file) => file.path)
  return appendPathsToPrompt(expanded, trailing)
}

/** Formats seconds as `m:ss` (or `h:mm:ss` when an hour or longer). */
export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00'
  const total = Math.floor(seconds)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const secs = total % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(secs)}` : `${minutes}:${pad(secs)}`
}

/** Downsamples PCM samples into `bars` normalized peak heights in `[0.12, 1]` for a compact waveform. */
export function sampleWaveform(samples: ArrayLike<number>, bars = 28): number[] {
  if (bars <= 0) return []
  if (samples.length === 0) return Array.from({ length: bars }, () => 0.15)
  const step = samples.length / bars
  const raw: number[] = []
  let peak = 0
  for (let i = 0; i < bars; i++) {
    const start = Math.floor(i * step)
    const end = Math.max(start + 1, Math.floor((i + 1) * step))
    // Sample up to ~256 evenly spaced points per bucket so long clips stay instant.
    const stride = Math.max(1, Math.floor((end - start) / 256))
    let max = 0
    for (let j = start; j < end && j < samples.length; j += stride) {
      const value = Math.abs(samples[j] ?? 0)
      if (value > max) max = value
    }
    raw.push(max)
    if (max > peak) peak = max
  }
  if (peak <= 0) return Array.from({ length: bars }, () => 0.15)
  return raw.map((value) => Math.max(0.12, Math.min(1, value / peak)))
}
