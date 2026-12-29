import { savePathFor } from './library'
import { magnetInfoHash } from './magnet'

export const DEMO_SEEDED_KEY = 'ripple:demo-seeded'
/** The name of the account this browser's list and groups belong to, set once its backup was read. */
export const SYNC_ACCOUNT_KEY = 'ripple:sync-account'
/** FKN's ID for that account, once FKN gave one. Unlike the name it never changes, and no two accounts share it. */
export const SYNC_ACCOUNT_ID_KEY = 'ripple:sync-account-id'
/** The volume and mute last set on the player. */
export const PLAYER_VOLUME_KEY = 'ripple:player-volume'
export const DRIVE_PACKAGE = 'npm:@banou/drive'

export const DEMO_MAGNET = 'magnet:?xt=urn:btih:08ada5a7a6183aae1e09d831df6748d566095a10&dn=Sintel&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337&tr=udp%3A%2F%2Fexplodie.org%3A6969&tr=udp%3A%2F%2Ftracker.torrent.eu.org%3A451&ws=https%3A%2F%2Fwebtorrent.io%2Ftorrents%2F'

/**
 * The sample's own directory. It has to be passed with the add: a .torrent added without one goes to the shared root, and
 * eviction reclaims only a torrent that owns its directory. The engine also tells the sample by it from a Sintel that a
 * page opened, which is under the cache root.
 */
export const DEMO_SAVE_PATH = savePathFor(magnetInfoHash(DEMO_MAGNET))
