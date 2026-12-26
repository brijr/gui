import { extendTailwindMerge, validators } from 'tailwind-merge'

const { isNumber } = validators

/*
 * Joins class names, and where two set the same thing (`pl-3` then `pl-1.5`), the later one
 * wins, so a `className` passed to a component overrides its defaults. tailwind-merge knows
 * Tailwind's own scales; these are Gui's (styles.css), so `text-small` reads as a size rather
 * than a color, and `z-chrome` as a layer.
 */
const merge = extendTailwindMerge<'scroll-stable' | 'scroll-fade'>({
  override: {
    theme: {
      color: [
        'canvas',
        'surface',
        'raised',
        'overlay',
        'line',
        'line-strong',
        'fill',
        'hover',
        'selected',
        'fg',
        'muted',
        'subtle',
        'accent',
        'accent-hover',
        'accent-fg',
        'accent-soft',
        'accent-text',
        'success',
        'success-soft',
        'warning',
        'warning-soft',
        'danger',
        'danger-soft',
        'knob',
        'thumb',
        'edge',
        'control-line',
        'tile',
        'tile-fg',
        'tile-edge',
        'scrim',
        'current',
        'transparent',
        'inherit',
      ],
      text: ['caption', 'small', 'body', 'title'],
      shadow: ['raised', 'popover', 'panel', 'sheet', 'control'],
      radius: ['sm', 'md', 'lg', 'xl'],
      ease: ['out', 'in-out', 'spring'],
      animate: ['spin', 'row-in', 'row-fade', 'place-in', 'click-ring', 'sweep', 'fade-in'],
    },
  },
  extend: {
    classGroups: {
      z: [{ z: ['sticky', 'chrome', 'popover'] }],
      // scroll-stable-3: the right padding a scroller keeps beside its scrollbar (styles.css)
      'scroll-stable': [{ 'scroll-stable': [isNumber] }],
      // Which of a scroller's edges fade: both, or the bottom alone
      'scroll-fade': ['scroll-fade', 'scroll-fade-top', 'scroll-fade-bottom'],
    },
    conflictingClassGroups: {
      p: ['scroll-stable'],
      px: ['scroll-stable'],
      pr: ['scroll-stable'],
      pe: ['scroll-stable'],
      'scroll-stable': ['pr', 'pe'],
    },
  },
})

export function cn(...classes: (string | false | null | undefined)[]) {
  return merge(...classes)
}
