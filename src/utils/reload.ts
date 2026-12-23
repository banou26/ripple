let reloading = false

/**
 * A module of its own so that tests can mock it: `location` cannot be redefined in a real browser. Guarded, since a
 * sandboxed frame can refuse the navigation.
 */
export const reloadPage = (): void => {
  reloading = true
  try { location.reload() } catch { reloading = false }
}

export const reloadingPage = (): boolean => reloading
