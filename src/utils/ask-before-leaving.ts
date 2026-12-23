import { reloadingPage } from './reload'

export const askBeforeLeaving = (): (() => void) => {
  const hold = (event: BeforeUnloadEvent) => { if (!reloadingPage()) event.preventDefault() }
  globalThis.addEventListener?.('beforeunload', hold)
  return () => globalThis.removeEventListener?.('beforeunload', hold)
}
