/**
 * Runs before every browser test: the frame `@fkn/lib` mounts in each page that imports it stays empty. With fkn.app's own
 * page in it the tests depended on what is deployed there. And Chromium 149 takes the focus from a framed page, as every
 * test's page is, when a page of another site arrives in a frame of its own within some milliseconds of the focus: 1 in 25
 * fresh pages on GitHub's runners lost it, and none of 300 with an empty frame.
 */
const { set, ...src } = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'src')!
Object.defineProperty(HTMLIFrameElement.prototype, 'src', {
  ...src,
  set (this: HTMLIFrameElement, address: string) { set!.call(this, String(address).startsWith('https://fkn.app/') ? 'about:blank' : address) },
})

export {}
