import { vi } from 'vitest'

// These suites exercise Ripple's own controls. Browser workers share storage, so a setting would race.
vi.mock('../../src/router/player-choice', () => ({ prefersBuiltInPlayer: () => true, choosePlayer: vi.fn() }))
