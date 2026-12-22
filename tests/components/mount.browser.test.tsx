import { afterEach, expect, test, vi } from 'vitest'
import { render } from 'vitest-browser-react'

import de from '../../src/locales/de.json'
import { showEnglish, showIn } from '../i18n/show-in'

vi.mock('../../src/router', () => ({ default: () => null }))
vi.mock('../../src/utils/use-ripple-update', () => ({ useRippleUpdate: () => true }))

const { default: Mount } = await import('../../src/components/mount')
const { IntlRoot } = await import('../../src/i18n')

afterEach(showEnglish)

test('an update on its way reads in the language of the page', async () => {
  await showIn('de', de)
  await render(<IntlRoot><Mount/></IntlRoot>)
  expect(document.querySelector('[role=status]')?.textContent).toBe('Ripple wird aktualisiert')
})
