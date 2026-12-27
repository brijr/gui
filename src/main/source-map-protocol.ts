export interface MapRequest {
  scriptUrl: string
  line: number
  column: number
  /** Exact scheme://host[:port] origin approved for remote source-map fetching. */
  allowedOrigin?: string
  /** `scriptUrl` is where the app's server gives the map itself, of the code it runs now. */
  served?: boolean
  /** When the page began to load: a map read for an earlier one can be of older code. */
  since?: number
  /** Asks something else of the script: whether it's built from a source (`isBuiltFrom`) */
  build?: Build
}

/** Code that runs in the page, and the file it should be of */
export interface Build {
  code: string
  source: string
}

export interface MappedPosition {
  source: string
  line: number
  column: number | undefined
  /** Of a served map: the source as it was when it was built */
  content?: string | null
}
