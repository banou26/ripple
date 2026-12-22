import { reloadingPage } from './reload'

/** Has the browser ask before this tab closes, until the function it returns is called. Never for the page's own reload. */
export const askBeforeLeaving = (): (() => void) => {
  const hold = (event: BeforeUnloadEvent) => { if (!reloadingPage()) event.preventDefault() }
  globalThis.addEventListener?.('beforeunload', hold)
  return () => globalThis.removeEventListener?.('beforeunload', hold)
}
