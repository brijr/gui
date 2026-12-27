export interface MapRequest {
  scriptUrl: string
  line: number
  column: number
  /** Exact scheme://host[:port] origin approved for remote source-map fetching. */
  allowedOrigin?: string
  /** `scriptUrl` is where the app's server gives the map itself, of the code it runs now. */
  served?: boolean
}

export interface MappedPosition {
  source: string
  line: number
  column: number | undefined
  /** Of a served map: the source as it was when it was built */
  content?: string | null
}
