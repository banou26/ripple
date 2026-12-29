const KEY = 'ripple:player'

/** The bundled player can use Ripple's own FlyHigh assets, which the separate Media Player app does not ship. */
export const prefersBuiltInPlayer = () => {
  try { return localStorage.getItem(KEY) === 'ripple' } catch { return false }
}

export const choosePlayer = (builtIn: boolean) => {
  try {
    if (builtIn) localStorage.setItem(KEY, 'ripple')
    else localStorage.removeItem(KEY)
  } catch { /* This browser can have storage turned off. */ }
}
