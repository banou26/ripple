/** Reading `window.top` across origins throws, which also means framed. A same-origin frame counts as framed. */
export const isFramed = (): boolean => {
  if (typeof window === 'undefined') return false
  try {
    return window.top !== window.self
  } catch {
    return true
  }
}
