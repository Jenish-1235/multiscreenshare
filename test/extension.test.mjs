// End-to-end test: loads the extension into Chrome, serves a fake Meet page
// at https://meet.google.com/, and drives the multi-screen picker.
//
// Set CHROME_PATH to a Chrome for Testing binary (branded Chrome ignores
// --load-extension).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';

const EXT = fileURLToPath(new URL('../extension', import.meta.url));
const PAGE = `<!doctype html><html><body>
  <button id="present">Present</button>
  <script>
    window.result = null;
    document.getElementById('present').onclick = () => {
      window.result = navigator.mediaDevices.getDisplayMedia({ video: true, audio: false })
        .then((s) => { window.stream = s; return 'ok'; }, (e) => e.name);
    };
  </script>
</body></html>`;

let browser;
let page;

before(async () => {
  browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH,
    headless: true,
    pipe: true,
    enableExtensions: [EXT],
    args: [
      '--no-sandbox',
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--auto-accept-this-tab-capture',
    ],
  });
});

after(async () => browser?.close());

async function openMeet() {
  page = await browser.newPage();
  await page.setRequestInterception(true);
  page.on('request', (r) =>
    r.url().startsWith('https://meet.google.com/')
      ? r.respond({ status: 200, contentType: 'text/html', body: PAGE })
      : r.continue(),
  );
  await page.goto('https://meet.google.com/abc-defg-hij');
  await page.waitForFunction(() => window.__multiScreenShareInstalled === true, { timeout: 5000 });
}

const panel = (sel) => `#multi-screen-share >>> ${sel}`;

test('layout: two 1080p screens side by side', async () => {
  await openMeet();
  const l = await page.evaluate(() =>
    window.__multiScreenShareLayout([{ w: 1920, h: 1080 }, { w: 1920, h: 1080 }], 'auto'),
  );
  assert.equal(l.width, 3840);
  assert.ok(l.height < 1080 && l.height > 1000, `height ${l.height}`);
  assert.equal(l.rects.length, 2);
  assert.ok(l.rects[1].x > l.rects[0].x + l.rects[0].w, 'gap between screens');
  await page.close();
});

test('layout: mixed sizes stacked, and grid of four', async () => {
  await openMeet();
  const [col, grid] = await page.evaluate(() => [
    window.__multiScreenShareLayout([{ w: 2560, h: 1440 }, { w: 1920, h: 1080 }], 'column'),
    window.__multiScreenShareLayout(Array(4).fill({ w: 1920, h: 1080 }), 'auto'),
  ]);
  assert.ok(col.width <= 3840 && col.height <= 2160);
  assert.equal(col.rects[0].w, col.rects[1].w);
  assert.ok(col.rects[1].y > col.rects[0].y);
  assert.equal(grid.rects.length, 4);
  assert.equal(grid.rects[0].y, grid.rects[1].y);
  assert.ok(grid.rects[2].y > grid.rects[0].y);
  await page.close();
});

// Headless Chrome's fake screen gives every capture the same id; make each
// capture look like a different display.
const distinctDisplays = () =>
  page.evaluate(() => {
    const ids = new WeakMap();
    let n = 0;
    const orig = MediaStreamTrack.prototype.getSettings;
    MediaStreamTrack.prototype.getSettings = function () {
      if (!ids.has(this)) ids.set(this, `display-${++n}`);
      return { ...orig.call(this), deviceId: ids.get(this) };
    };
  });

test('two screens are combined into one wide track', async () => {
  await openMeet();
  await distinctDisplays();
  await page.click('#present');
  await page.waitForSelector(panel('.card'));
  const single = await page.evaluate(() => {
    const t = document.getElementById('multi-screen-share').shadowRoot.querySelector('video').srcObject
      .getVideoTracks()[0];
    return t.getSettings();
  });

  await page.click(panel('.add'));
  await page.waitForFunction(
    () => document.getElementById('multi-screen-share').shadowRoot.querySelectorAll('.card').length === 2,
  );
  await page.click(panel('.primary'));
  assert.equal(await page.evaluate(() => window.result), 'ok');

  const info = await page.evaluate(async () => {
    const track = window.stream.getVideoTracks()[0];
    const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
    const frames = [];
    for (let i = 0; i < 3; i++) {
      const { value } = await reader.read();
      frames.push([value.displayWidth, value.displayHeight]);
      value.close();
    }
    reader.releaseLock();
    return {
      frames,
      settings: track.getSettings(),
      panelGone: !document.getElementById('multi-screen-share'),
      tracks: window.stream.getTracks().length,
    };
  });

  assert.ok(info.panelGone, 'panel closes after sharing');
  assert.equal(info.tracks, 1);
  assert.equal(info.settings.displaySurface, 'monitor');
  const [w, h] = info.frames.at(-1);
  // Two screens side by side (with a gap), scaled to fit 4K if needed.
  const expectedRatio = (2 * single.width) / single.height;
  assert.ok(Math.abs(w / h - expectedRatio) < 0.05, `ratio ${w}x${h} vs ${expectedRatio}`);
  assert.ok(w > single.width, `wider than one screen: ${w} > ${single.width}`);

  // Meet stops presenting by calling stop(): the track ends.
  const state = await page.evaluate(() => {
    const t = window.stream.getVideoTracks()[0];
    t.stop();
    return t.readyState;
  });
  assert.equal(state, 'ended');
  await page.close();
});

test('one screen is passed through untouched', async () => {
  await openMeet();
  await page.click('#present');
  await page.waitForSelector(panel('.primary'));
  await page.click(panel('.primary'));
  assert.equal(await page.evaluate(() => window.result), 'ok');
  const kind = await page.evaluate(() => window.stream.getVideoTracks()[0].constructor.name);
  assert.equal(kind, 'MediaStreamTrack');
  await page.close();
});

test('cancel rejects like a dismissed picker and stops capture', async () => {
  await openMeet();
  await page.click('#present');
  await page.waitForSelector(panel('.card'));
  await page.click(panel('.row button:not(.primary)'));
  assert.equal(await page.evaluate(() => window.result), 'NotAllowedError');
  await page.close();
});

test('picking an already-added display is rejected', async () => {
  await openMeet();
  await page.click('#present');
  await page.waitForSelector(panel('.card'));
  await page.click(panel('.add'));
  await page.waitForFunction(() =>
    document.getElementById('multi-screen-share').shadowRoot.querySelector('.error').textContent.includes('already'),
  );
  const cards = await page.evaluate(
    () => document.getElementById('multi-screen-share').shadowRoot.querySelectorAll('.card').length,
  );
  assert.equal(cards, 1);
  await page.click(panel('.primary'));
  assert.equal(await page.evaluate(() => window.result), 'ok');
  await page.close();
});
