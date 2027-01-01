import { expect, test } from './offline'

test('global Disable DHT and Disable PeX toggles persist across reload and sync to IndexedDB', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(String(error)))

  await page.goto('/settings')
  const dht = page.getByLabel('Disable DHT')
  const pex = page.getByLabel('Disable PeX')
  await expect(dht).toBeVisible()
  await expect(pex).toBeVisible()
  await expect(dht).not.toBeChecked()
  await expect(pex).not.toBeChecked()

  await dht.check()
  await pex.check()
  await expect(dht).toBeChecked()
  await expect(pex).toBeChecked()

  await page.reload()
  await expect(dht).toBeChecked()
  await expect(pex).toBeChecked()

  const storedLocal = await page.evaluate(() => JSON.parse(localStorage.getItem('ripple:network-settings') ?? 'null'))
  expect(storedLocal).toEqual({ disableDht: true, disablePex: true })

  // Navigate to home so the worker starts and confirm IDB keeps the setting.
  await page.getByRole('link', { name: 'Library' }).click()
  await expect(page.getByRole('link', { name: 'Ripple', exact: true })).toBeVisible()

  const storedIdb = await page.evaluate(() => new Promise((resolve) => {
    const req = indexedDB.open('keyval-store')
    req.onerror = () => resolve(null)
    req.onsuccess = () => {
      const db = req.result
      if (!db.objectStoreNames.contains('keyval')) { db.close(); resolve(null); return }
      const tx = db.transaction('keyval', 'readonly')
      const getReq = tx.objectStore('keyval').get('ripple:network-settings')
      getReq.onsuccess = () => { db.close(); resolve(getReq.result ?? null) }
      getReq.onerror = () => { db.close(); resolve(null) }
    }
  }))
  expect(storedIdb).toEqual({ disableDht: true, disablePex: true })

  await page.goto('/settings')
  await expect(dht).toBeChecked()
  await expect(pex).toBeChecked()

  await dht.uncheck()
  await pex.uncheck()
  await expect(dht).not.toBeChecked()
  await expect(pex).not.toBeChecked()

  await page.reload()
  await expect(dht).not.toBeChecked()
  await expect(pex).not.toBeChecked()

  expect(errors).toEqual([])
})
