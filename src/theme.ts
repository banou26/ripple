// The palette: no colour literal belongs outside this file. The ratios are WCAG 2.1's, held by tests/theme.test.ts: 4.5
// for text, 3.0 for large text and for the outline that alone identifies a control. Disabled controls are exempt.

export const PAGE_BG = '#0f0f0f'

export const SURFACE_BG = '#171717'

/** 1.05:1 against SURFACE_BG, so everything that floats also takes BORDER_STRONG. */
export const ELEVATED_BG = '#1c1c1c'

export const CONTROL_BG = '#242424'

/** Must stay lighter than CONTROL_BG: it is the whole hover signal. */
export const CONTROL_HOVER_BG = '#2e2e2e'

/** Labelled in TEXT only: TEXT_MUTED is 4.0:1 on it. */
export const CONTROL_ACTIVE_BG = '#383838'

/** The page's own value on purpose, so an input reads as recessed on every surface. */
export const SUNKEN_BG = '#0f0f0f'

export const BORDER = '#272727'

export const BORDER_STRONG = '#3a3a3a'

/**
 * The outline of a control that nothing else identifies, which WCAG 1.4.11 wants at 3:1: 3.4:1 on CONTROL_BG, 3.9:1 on
 * SURFACE_BG, where BORDER is 1.2:1. A button does not need it, since its label identifies it.
 */
export const BORDER_INTERACTIVE = '#757575'

export const TEXT = '#f2f2f2'

/** AA up to a hovered control, where it is 4.6:1. */
export const TEXT_MUTED = '#969696'

/** AA on PAGE_BG (5.0:1) and SURFACE_BG (4.7:1) only: 4.4:1 on ELEVATED_BG and 4.0:1 on CONTROL_BG, so never on a button. */
export const TEXT_FAINT = '#828282'

/** For disabled controls only: below AA on every surface. */
export const TEXT_DISABLED = '#6b6b6b'

export const TEXT_ON_LIGHT = '#0f0f0f'

export const EMPHASIS = '#f2f2f2'

/**
 * Darker, since nothing is brighter than EMPHASIS, and clear of #7a7a7a, which is what a primary button disabled at 45%
 * composites to over a card: a hover near it makes an enabled button look disabled.
 */
export const EMPHASIS_HOVER = '#d0d0d0'

/** Several controls set `outline: none` and draw their ring with a box-shadow, so this is their only sign of focus. */
export const FOCUS_RING = '#f2f2f2'

export const OVERLAY_BG = 'rgba(0, 0, 0, 0.75)'

/**
 * Behind text laid over video, where no fixed colour is safe. The gradient the player draws under its own control bar,
 * mirrored, stops included: a flat band would end on a hard edge across the picture.
 */
export const VIDEO_SCRIM = 'linear-gradient(180deg, rgba(0, 0, 0, 0.6) 0%, rgba(0, 0, 0, 0.45) 20%, rgba(0, 0, 0, 0.3) 40%, rgba(0, 0, 0, 0.15) 70%, transparent 100%)'

/** The scrim protects a band, and a glyph over a bright frame inside it still needs an edge of its own. */
export const VIDEO_TEXT_SHADOW = 'rgba(0, 0, 0, 1)'

export const OK = '#7dd3a0'

/** Text and borders of a warning, never a fill. */
export const WARN = '#fbbf24'

/** 4.9:1 on a hovered control, where a destructive button lives and #ef4444 is 3.6:1. */
export const DANGER = '#f87171'

/** For a fill. Pair with TEXT, never with DANGER. */
export const DANGER_SOLID = '#ef4444'

/*
 * One hue per torrent state, given out in badge-style.ts. As chip text on its own tint (STATE_TINT_ALPHA) over every fill
 * a row can have, the worst is STATE_ERROR on a row both ticked and selected, 4.65:1.
 */
export const STATE_DOWN = '#66c0f4'
export const STATE_UP = OK
export const STATE_PAUSED = '#eab04e'
export const STATE_QUEUED = '#b09cff'
/** Lighter than DANGER, which falls under AA on its own tint. */
export const STATE_ERROR = '#ff8787'
/** Never the error hue: most of a long-kept library is in this state. */
export const STATE_MISSING = TEXT_MUTED

/** A step quieter than its words (3.4:1 on a row), since a run of these rows joins into one line in the table. */
export const STATE_MISSING_EDGE = TEXT_DISABLED

export const STATE_TINT_ALPHA = 0.13

export const tint = (hex: string, alpha = STATE_TINT_ALPHA): string => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

export const GROUP_BAND = `linear-gradient(to var(--inline-end, right), ${tint(STATE_DOWN, 0.1)}, ${tint(STATE_DOWN, 0)} 60%)`

export const GROUP_TEXT = '#c7d5e0'

export const GROUP_COUNT_BG = tint(STATE_DOWN, 0.16)

/**
 * Two series told apart by brightness, 4.8:1 between them and 3.4:1 from the quieter one to its card. A third would need a
 * shape or a dash pattern, since no grey between these two can be told apart on a sparkline.
 */
export const CHART_PRIMARY = '#f2f2f2'
export const CHART_PRIMARY_FILL = 'rgba(242, 242, 242, 0.16)'
export const CHART_SECONDARY = '#6b6b6b'

export const HOVER_WASH = 'rgba(255, 255, 255, 0.07)'

/**
 * Laid over the fill a ticked row already has. As strong as TEXT_MUTED allows: 5.4:1 on it over SURFACE_BG and 4.6:1 over
 * CONTROL_BG, where 0.06 would fall to 4.46.
 */
export const PICKED_WASH = 'rgba(242, 242, 242, 0.05)'

/** Around a control drawn on a picture: an EMPHASIS ring keeps 3.5:1 beside it on a white one, more on any darker. */
export const PICTURE_SHADE = 'rgba(0, 0, 0, 0.5)'
