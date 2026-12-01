# Multi-Screen Share for Meet

A Chrome extension that lets you present several monitors at once in Google Meet.
The screens are combined side by side into one video that Meet shares like any other screen.

## Install

1. Copy `multiscreenshare.zip` to your laptop and unzip it (or copy the `extension/` folder).
2. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, pick the unzipped folder.
3. Reload any open Meet tabs.

Works in Chrome, Edge, Brave and Arc (any Chromium browser).

## Use

1. In a Meet call, click **Present** and pick your first monitor in the screen picker as usual
   (on recent macOS this is the system picker; elsewhere it's Chrome's "Entire screen" tab).
2. A panel appears at the top of the Meet tab. Click **+ Add screen**; the same picker opens again, so pick your next monitor. Repeat as needed.
   Picking a display that's already added is caught and ignored.
3. Use ◀ ▶ to match your desk layout, choose a layout (Auto, Side by side, Stacked, Grid), then click **Share N screens**.

To share just one screen, click **Share 1 screen**. Meet gets the original capture, unchanged.
**Cancel** or Esc cancels the whole thing. Stopping one monitor from Chrome's "sharing" bar removes it from the layout; stopping in Meet stops them all.

## Notes

- The combined video is capped at 3840×2160 (two 1080p screens become 3840×1080). Meet sends what your bandwidth allows, so viewers should use full screen to read small text.
- Audio from the first capture (tab or system audio) is kept.
- How it works: `extension/inject.js` wraps `navigator.mediaDevices.getDisplayMedia` on meet.google.com, reads each screen with `MediaStreamTrackProcessor` and draws them onto one canvas. The result goes out through a `MediaStreamTrackGenerator`, which keeps working while the Meet tab is in the background.

## Develop

```sh
npm install
CHROME_PATH=/path/to/chrome-for-testing/chrome npm test   # end-to-end tests in headless Chrome
npm run package                                            # builds multiscreenshare.zip
```
