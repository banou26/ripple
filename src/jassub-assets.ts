// Built by a pass of its own (vite.jassub.config.ts) into build/jassub with stable names, which src/router/embed.tsx
// addresses by path: the app build would hash them, and call the worker `assets/worker-<hash>.js`, the name
// scripts/build-sw.mjs keeps for the engine's. Built and not copied, since the worker imports by bare specifier.
// Exported, never a bare import: since vite 8.3.0 (#22473) a build drops a worker whose url no output chunk references,
// and a bare import tree-shakes to nothing (measured with vite-plus 0.3.3).
export { default as worker } from 'jassub/dist/worker/worker.js?worker&url'
import 'jassub/dist/wasm/jassub-worker-modern.wasm?no-inline&url'
import 'jassub/dist/wasm/jassub-worker-modern.js?no-inline&url'
import 'jassub/dist/wasm/jassub-worker.wasm?no-inline&url'
import 'jassub/dist/wasm/jassub-worker.js?no-inline&url'
import 'jassub/dist/default.woff2?no-inline&url'
import '@banou/media-player/noto-sans-jp.otf?no-inline&url'
