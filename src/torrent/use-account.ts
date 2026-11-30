import { useCallback, useEffect, useState } from 'react'

import { account } from '@fkn/lib'

export type AccountInfo = Awaited<ReturnType<typeof account.info>>

// info() has no deadline, so a stalled broker resolves undefined: not observed, never signed out
const readAccount = (): Promise<AccountInfo | undefined> =>
  Promise.race([
    account.info(),
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 4_000)),
  ])

export const useAccount = () => {
  const [info, setInfo] = useState<AccountInfo>(null)
  const [ready, setReady] = useState(false)

  const refresh = useCallback(
    () => readAccount().then((next) => { if (next !== undefined) setInfo(next); setReady(true) }).catch(() => setReady(true)),
    [],
  )

  useEffect(() => {
    let cancelled = false
    const unsubscribe = account.onChange(() => { if (!cancelled) refresh() })
    refresh()
    const id = window.setInterval(() => { if (!cancelled) refresh() }, 30_000)
    return () => {
      cancelled = true
      window.clearInterval(id)
      unsubscribe.then((off) => off()).catch(() => {})
    }
  }, [refresh])

  const logout = useCallback(async () => {
    await account.logout().catch(() => {})
    await refresh()
  }, [refresh])

  return { info, ready, logout }
}

export type Account = ReturnType<typeof useAccount>
