// Loaded into the embedder's page by tests/embedder.ts. Puts the one function a spec
// needs where `page.evaluate` can reach it.
import { mediaPlayer } from '@banou/media-player/remote'

declare global { interface Window { mediaPlayer: typeof mediaPlayer } }
window.mediaPlayer = mediaPlayer
