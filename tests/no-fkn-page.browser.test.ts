import { expect, it } from 'vitest'

import '@fkn/lib'

it('leaves the frame of @fkn/lib without fkn.app\'s page', async () => {
  await expect.poll(() => document.querySelector('iframe')?.src).toBe('about:blank')
})
