/** Ripple inside stub is a torrent.fkn.app frame, same site as stub, so it shares this storage with a ripple tab. */
export const NORMALIZE_VOLUME_KEY = 'ripple:normalize-volume'

export const normalizeVolumeSaved = (read: (key: string) => string | null): boolean => {
  try { return read(NORMALIZE_VOLUME_KEY) !== '0' } catch { return true }
}
