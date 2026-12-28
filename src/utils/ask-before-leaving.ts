import { reloadingPage } from './reload'

export const askBeforeLeaving = (mode: 'confirm' | 'background' = 'confirm'): (() => void) => {
  const hold = (event: BeforeUnloadEvent) => {
    // FKN on Android dispatches its own event to check for work. A real navigation is trusted.
    if (mode === 'background' && event.isTrusted) return
    if (!reloadingPage()) event.preventDefault()
  }
  globalThis.addEventListener?.('beforeunload', hold)
  return () => globalThis.removeEventListener?.('beforeunload', hold)
}
