# Multi-Screen Share for Meet

A Chrome extension that lets you present several monitors at once in Google Meet.
The screens are combined into one video (side by side, stacked or in a grid) that Meet shares like any other screen.

## Install

1. Build the zip with `npm run package` (it writes `multiscreenshare.zip` to the repo root; the zip isn't checked in).
   Copy it to your laptop and unzip it, or just copy the `extension/` folder.
2. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, pick the unzipped folder (the one containing `manifest.json`).
3. Reload any open Meet tabs.

Should work in any recent Chromium browser (Chrome, Edge, Brave, Arc). It needs content scripts in the page's `MAIN` world, which means Chrome 111 or later.

### Permissions

None. The manifest asks for no `permissions` or `host_permissions`. The only thing it declares is a content script
(`inject.js`) that runs on `https://meet.google.com/*`, in all frames, at `document_start`, in the page's own (`MAIN`) JavaScript world.
It has to run in the page's world so it can wrap Meet's call to `getDisplayMedia`, and it has to run at `document_start` so the wrapper is in place before Meet uses it.
It doesn't run on any other site, and it doesn't send anything anywhere; the only thing it stores is your last layout choice, in Meet's `localStorage`.

## Use

1. In a Meet call, click **Present** and pick your first monitor in the screen picker as usual
   (on recent macOS this is the system picker; elsewhere it's Chrome's "Entire screen" tab).
2. A panel appears at the top of the Meet tab with a live preview of each screen. Click **+ Add screen**; the same picker opens again, so pick your next monitor. Repeat as needed.
   Picking a display that's already added is caught: it's dropped and the panel says so.
3. Use ◀ ▶ to match your desk layout (✕ removes a screen), choose a layout, then click **Share N screens**.
   - **Auto**: side by side for up to 3 screens, a grid for 4 or more.
   - **Side by side**, **Stacked**, **Grid**.

   The layout you pick is remembered for next time.

To share just one screen, click **Share 1 screen**. Meet gets the original capture, unchanged.
**Cancel**, Esc, or removing every screen cancels the whole thing (Meet sees it as a dismissed picker). Stopping one monitor from Chrome's "sharing" bar removes it from the layout; stopping in Meet stops them all.

## Notes

- The combined video is capped at 3840×2160 and scaled down to fit, keeping the aspect ratio. There's an 8 px gap between screens, so two 1080p screens side by side come out at about 3840×1078. Meet sends what your bandwidth allows, so viewers should use full screen to read small text.
- Screens of different sizes are scaled to match (same height side by side, same width stacked, same cell size in a grid); leftover space is black.
- Output is at most 30 fps. When nothing on screen changes, a frame is still sent every second.
- Audio from the first capture (tab or system audio) is kept. The extra pickers ask for video only.
- How it works: `extension/inject.js` wraps `navigator.mediaDevices.getDisplayMedia` on meet.google.com, reads each screen with `MediaStreamTrackProcessor` and draws them onto one canvas. The result goes out through a `MediaStreamTrackGenerator`, which keeps working while the Meet tab is in the background.
  If those APIs aren't available it falls back to `<video>` elements and `canvas.captureStream()`, which the browser may throttle when the tab is in the background.

### Limitations

- Google Meet only (`meet.google.com`).
- The panel appears every time you present, even if you only want one screen; click **Share 1 screen** to carry on as normal.
- Once you click **Share**, the set of screens, their order and the layout are fixed. To change them, stop presenting and start again. (Stopping one screen still removes it.)
- The extra pickers leave out the Meet tab itself; otherwise any screen, window or tab the picker offers can be added.
- Duplicate detection relies on Chrome's capture label/device ID for the display. If the browser doesn't provide one, the same display can be added twice.
- Meet is told the shared track is a monitor at the combined size, and its requests to change resolution or frame rate are ignored.

## Develop

```sh
npm install
CHROME_PATH=/path/to/chrome-for-testing/chrome npm test   # end-to-end tests in headless Chrome
npm run package                                            # builds multiscreenshare.zip
npm run icons                                              # regenerates extension/icons/{16,48,128}.png
```

`npm test` runs `node --test test/`. The tests use Puppeteer to load the extension into Chrome, serve a fake Meet page at
`https://meet.google.com/` and drive the panel with fake capture devices. `CHROME_PATH` has to point at a
[Chrome for Testing](https://googlechromelabs.github.io/chrome-for-testing/) binary, because branded Chrome ignores `--load-extension`.

`npm run icons` draws the icon (two monitors on a blue tile) with no dependencies beyond Node. `npm run package` needs the `zip` command.

### Layout

```
extension/
  manifest.json       Manifest V3; one content script on meet.google.com, no permissions
  inject.js           everything: getDisplayMedia wrapper, picker panel, layout and compositing
  icons/              16, 48 and 128 px PNGs (generated)
scripts/
  make-icons.mjs      generates extension/icons/
test/
  extension.test.mjs  end-to-end tests (Puppeteer + node:test)
package.json          npm scripts: test, package, icons
```
