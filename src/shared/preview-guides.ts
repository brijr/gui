// Its own module, like preview-text.ts: the preview's preload builds as one file.

/**
 * Preview → main, from the preview's own preload (src/preload/preview.ts): what the rulers and
 * guides need from the page.
 */
export const PreviewGuides = {
  /** (x: number, y: number): how far the page is scrolled, in its CSS pixels */
  scroll: 'preview-guides:scroll',
  /** ⇧R pressed in the page, outside anything that takes typing */
  toggle: 'preview-guides:toggle',
} as const

/**
 * The R of ⇧R. A keyboard that types no Latin letters (Russian, Greek) has it where R is; on one
 * that does (French, Dvorak) only its own R counts, wherever that is.
 */
export const isRulersKey = ({ key, code }: { key: string; code: string }) =>
  key === 'R' || (code === 'KeyR' && /^[^\p{Script=Latin}\p{Script=Common}]$/u.test(key))
