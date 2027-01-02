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
  /**
   * What main has read already, by its address, for an app at a name such as https://myapp.test:
   * the worker, which trusts no certificate but Node.js's, fetches nothing itself then.
   */
  given?: Record<string, string>
}

/** Code that runs in the page, and the file it should be of */
export interface Build {
  /** Null: only whether the script is made of `source` */
  code: string | null
  source: string
  /** The path of that file */
  file: string
  /** The map may have what tools add to the file (`withoutMarks`), and other line ends */
  marked?: boolean
  /** Asks whether an element's place in the script still is what it was found to be, too */
  at?: PlaceInScript
}

/** A component's code as the page runs it, and where that is in the script the page got: from 1 */
export interface CodeAt {
  code: string
  line: number
  column: number
}

/** Where an element was made in the script the page got, and what that was mapped to */
export interface PlaceInScript {
  line: number
  column: number
  found: { line: number; column?: number }
  /** The component that drew it and those around that, nearest first */
  within: CodeAt[]
}

export interface MappedPosition {
  source: string
  line: number
  column: number | undefined
  /** Of a served map: the source as it was when it was built */
  content?: string | null
}

/** What tools for developers add to tags and components, and say nothing of in their map */
const MARKS =
  /(?<![ \t])[ \t]+data-[\w-]+=(?:"[^"\n]*"|'[^'\n]*'|\{[^{}\n]*\})|"data-insp-path": __codeInspectorPath(?:, )?|\b__codeInspectorProps\b/g
/** They can leave a space there. */
const BEFORE_END = /(?<![ \t])[ \t]+(?=\/?>)/g
export const withoutMarks = (text: string) =>
  text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(MARKS, '')
    .replace(BEFORE_END, '')
