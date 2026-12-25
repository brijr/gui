import viewportCatalogCsv from './viewport-catalog.csv?raw'

/**
 * Popular phone, tablet, laptop, and display CSS-px viewport dimensions for agent and picker reference.
 *
 * Raw device data lives in `./viewport-catalog.csv` (sourced in part from https://yesviz.com/mobiles.php).
 */
export interface PopularViewportPreset {
  name: string
  width: number
  height: number
  /** Additional model names sharing this exact CSS-px viewport, surfaced individually when searching. */
  aliases?: readonly string[]
}

/** Parses one RFC 4180 CSV line, handling double-quoted fields and escaped `""` quotes. */
function parseCsvLine(line: string): string[] {
  const fields: string[] = []
  let field = ''
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          field += '"'
          i++
        } else {
          quoted = false
        }
      } else {
        field += ch
      }
    } else if (ch === '"') {
      quoted = true
    } else if (ch === ',') {
      fields.push(field)
      field = ''
    } else {
      field += ch
    }
  }
  if (quoted) throw new Error(`Unterminated quoted field in viewport-catalog.csv: ${line}`)
  fields.push(field)
  return fields
}

function parseViewportCatalog(csv: string): readonly PopularViewportPreset[] {
  const entries: PopularViewportPreset[] = []
  let sawHeader = false

  for (const rawLine of csv.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const fields = parseCsvLine(line)
    if (!sawHeader) {
      if (
        fields.length !== 4 ||
        fields[0] !== 'name' ||
        fields[1] !== 'width' ||
        fields[2] !== 'height' ||
        fields[3] !== 'aliases'
      ) {
        throw new Error(`Invalid header in viewport-catalog.csv: ${line}`)
      }
      sawHeader = true
      continue
    }
    if (fields.length !== 4) {
      throw new Error(`Expected 4 columns in viewport-catalog.csv: ${line}`)
    }
    const name = fields[0].trim()
    const width = Number(fields[1])
    const height = Number(fields[2])
    if (
      !name ||
      !Number.isInteger(width) ||
      width <= 0 ||
      !Number.isInteger(height) ||
      height <= 0
    ) {
      throw new Error(`Invalid row in viewport-catalog.csv: ${line}`)
    }
    const aliases = fields[3]
      ? fields[3]
          .split('|')
          .map((alias) => alias.trim())
          .filter(Boolean)
      : []
    entries.push(aliases.length > 0 ? { name, width, height, aliases } : { name, width, height })
  }

  if (!sawHeader) throw new Error('Missing header in viewport-catalog.csv')
  return entries
}

export const POPULAR_VIEWPORT_PRESETS: readonly PopularViewportPreset[] =
  parseViewportCatalog(viewportCatalogCsv)

export function formatPopularViewports(): string {
  return POPULAR_VIEWPORT_PRESETS.map((p) => `${p.name} (${p.width}×${p.height})`).join(', ')
}

/**
 * Searches popular viewport presets and their model aliases.
 * - Empty query returns the deduplicated canonical browse list.
 * - Non-empty query matches every whitespace-separated token against each candidate name and
 *   dimensions (`WxH` / `W × H`), surfacing exact matching model names while dropping longer
 *   same-entry aliases when a shorter match is already a strict substring (e.g. `galaxy s26`
 *   emits `Galaxy S26` instead of both `Galaxy S26` and `Samsung Galaxy S26`, while `samsung`
 *   emits `Samsung Galaxy S26`).
 */
export function searchPopularViewports(
  query: string,
): { name: string; width: number; height: number }[] {
  const q = query.trim().toLowerCase()
  if (!q) {
    return POPULAR_VIEWPORT_PRESETS.map(({ name, width, height }) => ({ name, width, height }))
  }
  const tokens = q.split(/\s+/).filter(Boolean)
  const seen = new Set<string>()
  const results: { name: string; width: number; height: number }[] = []

  for (const entry of POPULAR_VIEWPORT_PRESETS) {
    const candidates = [entry.name, ...(entry.aliases ?? [])]
    const sizeText = `${entry.width}x${entry.height} ${entry.width} × ${entry.height}`
    const matched = candidates.filter((candidate) => {
      const haystack = `${candidate.toLowerCase()} ${sizeText}`
      return tokens.every((token) => haystack.includes(token))
    })
    const deduped = matched.filter((candidate) => {
      const lower = candidate.toLowerCase()
      return !matched.some((other) => {
        const otherLower = other.toLowerCase()
        return otherLower !== lower && lower.endsWith(` ${otherLower}`)
      })
    })
    for (const name of deduped) {
      const key = `${entry.width}x${entry.height}:${name.toLowerCase()}`
      if (seen.has(key)) continue
      seen.add(key)
      results.push({ name, width: entry.width, height: entry.height })
    }
  }

  return results
}
