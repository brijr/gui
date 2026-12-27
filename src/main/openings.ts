/** What a tab is showing, or about to: enough to tell whether it still wants an opening. */
interface OpeningTab {
  projectRoot: string | null
  remoteOrigin: string | null
}

/**
 * Projects, canvases and remote previews on their way into a tab, by real path or origin, so a
 * double-click can't open one twice.
 */
export class Openings<Tab extends OpeningTab> {
  private readonly tabs = new Map<string, Tab>()

  /**
   * Whether `key` is on its way into a tab that still wants it. An opening whose tab was closed
   * meanwhile takes a moment to wind down, and must not swallow the next request for the same
   * project.
   */
  readonly has = (key: string) => {
    const tab = this.tabs.get(key)
    return tab?.projectRoot === key || tab?.remoteOrigin === key
  }

  /** Counts `key` as opening in `tab` until `open` is over. */
  async during(key: string, tab: Tab, open: () => Promise<unknown>) {
    this.tabs.set(key, tab)
    try {
      await open()
    } finally {
      if (this.tabs.get(key) === tab) this.tabs.delete(key)
    }
  }
}
