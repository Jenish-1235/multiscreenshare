// Multi-Screen Share for Meet
//
// Runs in the page's own JavaScript world on meet.google.com. It wraps
// navigator.mediaDevices.getDisplayMedia so that when Meet asks for a screen,
// the user can pick several. The screens are combined into a single video
// track, which is handed back to Meet as if it were one big screen.
//
// Meet enforces Trusted Types, so the UI is built with createElement and
// textContent only (no innerHTML).

(() => {
  'use strict';

  if (window.__multiScreenShareInstalled) return;
  window.__multiScreenShareInstalled = true;

  if (typeof MediaDevices === 'undefined' || !MediaDevices.prototype.getDisplayMedia) return;

  const realGetDisplayMedia = MediaDevices.prototype.getDisplayMedia;

  const MAX_W = 3840;
  const MAX_H = 2160;
  const GAP = 8;
  const FPS = 30;
  const LAYOUT_KEY = 'multiScreenShare.layout';
  const LAYOUTS = [
    ['auto', 'Auto'],
    ['row', 'Side by side'],
    ['column', 'Stacked'],
    ['grid', 'Grid'],
  ];

  const log = (...args) => console.info('[multi-screen-share]', ...args);

  function loadLayout() {
    try {
      const v = localStorage.getItem(LAYOUT_KEY);
      return LAYOUTS.some(([k]) => k === v) ? v : 'auto';
    } catch {
      return 'auto';
    }
  }

  function saveLayout(v) {
    try {
      localStorage.setItem(LAYOUT_KEY, v);
    } catch {
      /* storage may be blocked; the default is fine */
    }
  }

  function stopStream(stream) {
    for (const t of stream.getTracks()) t.stop();
  }

  function userCancelled() {
    return new DOMException('Permission denied by user', 'NotAllowedError');
  }

  // Options for the second and later pickers. A CaptureController can only be
  // used once, and only the first capture should carry audio.
  function extraOptions(options) {
    const opts = { ...(options || {}) };
    delete opts.controller;
    delete opts.preferCurrentTab;
    delete opts.systemAudio;
    opts.audio = false;
    opts.video = opts.video || true;
    opts.selfBrowserSurface = 'exclude';
    opts.surfaceSwitching = 'exclude';
    opts.monitorTypeSurfaces = 'include';
    return opts;
  }

  MediaDevices.prototype.getDisplayMedia = async function getDisplayMedia(options) {
    // The first picker uses Meet's own click, exactly like normal.
    const first = await realGetDisplayMedia.call(this, options);
    if (first.getVideoTracks().length === 0) return first;

    const streams = await choose(this, options, first);
    if (streams.length === 1) return streams[0];

    log(`combining ${streams.length} screens`);
    return composite(streams);
  };

  // ---------------------------------------------------------------------------
  // Layout
  // ---------------------------------------------------------------------------

  // sizes: [{w, h}], returns {width, height, rects: [{x, y, w, h}]}
  function computeLayout(sizes, mode) {
    const n = sizes.length;
    if (mode === 'auto') mode = n <= 3 ? 'row' : 'grid';

    let W;
    let H;
    let rects;
    if (mode === 'row') {
      H = Math.max(...sizes.map((s) => s.h));
      let x = 0;
      rects = sizes.map((s) => {
        const w = (s.w * H) / s.h;
        const r = { x, y: 0, w, h: H };
        x += w + GAP;
        return r;
      });
      W = x - GAP;
    } else if (mode === 'column') {
      W = Math.max(...sizes.map((s) => s.w));
      let y = 0;
      rects = sizes.map((s) => {
        const h = (s.h * W) / s.w;
        const r = { x: 0, y, w: W, h };
        y += h + GAP;
        return r;
      });
      H = y - GAP;
    } else {
      const cols = Math.ceil(Math.sqrt(n));
      const rows = Math.ceil(n / cols);
      const cw = Math.max(...sizes.map((s) => s.w));
      const ch = Math.max(...sizes.map((s) => s.h));
      W = cols * cw + (cols - 1) * GAP;
      H = rows * ch + (rows - 1) * GAP;
      rects = sizes.map((s, i) => {
        const k = Math.min(cw / s.w, ch / s.h);
        const w = s.w * k;
        const h = s.h * k;
        const cx = (i % cols) * (cw + GAP);
        const cy = Math.floor(i / cols) * (ch + GAP);
        return { x: cx + (cw - w) / 2, y: cy + (ch - h) / 2, w, h };
      });
    }

    const k = Math.min(1, MAX_W / W, MAX_H / H);
    const even = (v) => Math.max(2, Math.round(v / 2) * 2);
    return {
      width: even(W * k),
      height: even(H * k),
      rects: rects.map((r) => ({
        x: Math.round(r.x * k),
        y: Math.round(r.y * k),
        w: Math.round(r.w * k),
        h: Math.round(r.h * k),
      })),
    };
  }

  // ---------------------------------------------------------------------------
  // Compositing
  // ---------------------------------------------------------------------------

  function makeCanvas(w, h) {
    if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  }

  function composite(streams) {
    const layoutMode = loadLayout();
    const useGenerator =
      typeof MediaStreamTrackGenerator !== 'undefined' && typeof VideoFrame !== 'undefined';
    const useProcessor = typeof MediaStreamTrackProcessor !== 'undefined';

    // One slot per screen. Each slot keeps its latest frame in its own canvas,
    // so the output can be redrawn at any time (screens only send frames when
    // something changes).
    const slots = streams.map((stream) => {
      const track = stream.getVideoTracks()[0];
      const s = track.getSettings();
      const w = s.width || 1920;
      const h = s.height || 1080;
      return { stream, track, w, h, canvas: makeCanvas(w, h), hasFrame: false, stop: null };
    });

    let layout = null;
    let out;
    let outTrack;
    let writer = null;
    let pendingWrites = 0;
    let closed = false;
    let dirty = true;
    let lastEmit = 0;
    let emitTimer = null;

    if (useGenerator) {
      out = makeCanvas(2, 2);
      const gen = new MediaStreamTrackGenerator({ kind: 'video' });
      writer = gen.writable.getWriter();
      outTrack = gen;
    } else {
      out = document.createElement('canvas');
      out.width = 2;
      out.height = 2;
      outTrack = out.captureStream(0).getVideoTracks()[0];
    }
    const ctx = out.getContext('2d', { alpha: false });

    function relayout() {
      const live = slots.filter((s) => s.track.readyState === 'live');
      layout = live.length ? computeLayout(live.map((s) => ({ w: s.w, h: s.h })), layoutMode) : null;
      live.forEach((s, i) => (s.rect = layout.rects[i]));
      if (layout && (out.width !== layout.width || out.height !== layout.height)) {
        out.width = layout.width;
        out.height = layout.height;
      }
      markDirty();
    }

    function ingest(slot, source, w, h) {
      if (closed || !w || !h) return;
      if (w !== slot.w || h !== slot.h) {
        slot.w = w;
        slot.h = h;
        slot.canvas.width = w;
        slot.canvas.height = h;
        slot.canvas.getContext('2d').drawImage(source, 0, 0, w, h);
        slot.hasFrame = true;
        relayout();
        return;
      }
      slot.canvas.getContext('2d').drawImage(source, 0, 0, w, h);
      slot.hasFrame = true;
      markDirty();
    }

    function markDirty() {
      dirty = true;
      if (emitTimer || closed) return;
      const wait = lastEmit + 1000 / FPS - performance.now();
      if (wait <= 0) emit();
      else emitTimer = setTimeout(() => {
        emitTimer = null;
        emit();
      }, wait);
    }

    function emit() {
      if (closed || !dirty || !layout) return;
      if (useGenerator && pendingWrites > 2) {
        // Encoder is behind; try again shortly instead of queueing frames.
        emitTimer = setTimeout(() => {
          emitTimer = null;
          emit();
        }, 1000 / FPS);
        return;
      }
      dirty = false;
      lastEmit = performance.now();

      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, out.width, out.height);
      for (const s of slots) {
        if (s.track.readyState !== 'live' || !s.hasFrame || !s.rect) continue;
        ctx.drawImage(s.canvas, s.rect.x, s.rect.y, s.rect.w, s.rect.h);
      }

      if (useGenerator) {
        const frame = new VideoFrame(out, { timestamp: Math.round(lastEmit * 1000) });
        pendingWrites++;
        writer
          .write(frame)
          .catch(() => frame.close())
          .finally(() => pendingWrites--);
      } else if (outTrack.requestFrame) {
        outTrack.requestFrame();
      }
    }

    function startReading(slot) {
      if (useProcessor) {
        const reader = new MediaStreamTrackProcessor({ track: slot.track }).readable.getReader();
        slot.stop = () => reader.cancel().catch(() => {});
        (async () => {
          for (;;) {
            let res;
            try {
              res = await reader.read();
            } catch {
              break;
            }
            if (res.done) break;
            const frame = res.value;
            try {
              ingest(slot, frame, frame.displayWidth, frame.displayHeight);
            } finally {
              frame.close();
            }
          }
        })();
      } else {
        // Fallback for browsers without insertable streams.
        const video = document.createElement('video');
        video.muted = true;
        video.playsInline = true;
        video.srcObject = new MediaStream([slot.track]);
        video.play().catch(() => {});
        const timer = setInterval(() => {
          if (video.readyState >= 2) ingest(slot, video, video.videoWidth, video.videoHeight);
        }, 1000 / FPS);
        slot.stop = () => {
          clearInterval(timer);
          video.srcObject = null;
        };
      }
    }

    function cleanup() {
      if (closed) return;
      closed = true;
      clearTimeout(emitTimer);
      clearInterval(keepAlive);
      for (const s of slots) {
        if (s.stop) s.stop();
        stopStream(s.stream);
      }
    }

    let endedFired = false;
    outTrack.addEventListener('ended', () => (endedFired = true));

    async function endOutput() {
      cleanup();
      if (writer) {
        try {
          await writer.close();
        } catch {
          /* already closed */
        }
      }
      // Make sure Meet notices that presenting is over.
      setTimeout(() => {
        if (!endedFired) outTrack.dispatchEvent(new Event('ended'));
      }, 100);
    }

    for (const slot of slots) {
      slot.track.addEventListener('ended', () => {
        if (closed) return;
        if (slots.every((s) => s.track.readyState !== 'live')) endOutput();
        else relayout();
      });
      startReading(slot);
    }

    // Keep a steady trickle of frames even when every screen is static.
    const keepAlive = setInterval(markDirty, 1000);

    // Meet stops presenting by calling stop() on the track it was given.
    const nativeStop = outTrack.stop.bind(outTrack);
    outTrack.stop = () => {
      cleanup();
      if (writer) writer.close().catch(() => {});
      nativeStop();
    };

    const nativeGetSettings = outTrack.getSettings.bind(outTrack);
    outTrack.getSettings = () => ({
      ...nativeGetSettings(),
      width: out.width,
      height: out.height,
      frameRate: FPS,
      displaySurface: 'monitor',
    });
    outTrack.applyConstraints = () => Promise.resolve();

    relayout();

    // Keep system/tab audio from the first screen, if it was shared.
    const audio = streams.flatMap((s) => s.getAudioTracks());
    return new MediaStream([outTrack, ...audio]);
  }

  // ---------------------------------------------------------------------------
  // Picker panel
  // ---------------------------------------------------------------------------

  const CSS = `
    :host { all: initial; }
    .panel {
      position: fixed; top: 16px; left: 50%; transform: translateX(-50%);
      z-index: 2147483647; width: min(640px, calc(100vw - 32px)); box-sizing: border-box;
      background: #202124; color: #e8eaed; border-radius: 12px; padding: 16px;
      box-shadow: 0 8px 32px rgba(0,0,0,.5); font: 14px/1.4 system-ui, sans-serif;
    }
    h2 { margin: 0 0 4px; font-size: 16px; font-weight: 600; }
    p { margin: 0 0 12px; color: #9aa0a6; font-size: 13px; }
    .list { display: flex; gap: 10px; overflow-x: auto; padding-bottom: 4px; }
    .card {
      flex: 0 0 168px; background: #303134; border-radius: 8px; padding: 6px;
      display: flex; flex-direction: column; gap: 4px;
    }
    video { width: 100%; aspect-ratio: 16/9; background: #000; border-radius: 4px; object-fit: contain; }
    .label { font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .tools { display: flex; gap: 4px; }
    .tools button { flex: 1; padding: 2px 0; }
    .add {
      flex: 0 0 120px; border: 1px dashed #5f6368; background: transparent; color: #8ab4f8;
      border-radius: 8px; font-size: 13px;
    }
    .row { display: flex; align-items: center; gap: 8px; margin-top: 14px; }
    .row .spacer { flex: 1; }
    button, select {
      font: inherit; color: #e8eaed; background: #3c4043; border: 0; border-radius: 6px;
      padding: 6px 12px; cursor: pointer;
    }
    button:hover, select:hover { background: #4a4e51; }
    button:disabled { opacity: .4; cursor: default; }
    .primary { background: #8ab4f8; color: #202124; font-weight: 600; }
    .primary:hover { background: #aecbfa; }
    .error { color: #f28b82; font-size: 12px; margin-top: 8px; min-height: 1em; }
  `;

  function el(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'text') node.textContent = v;
      else if (k === 'class') node.className = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node[k] = v;
    }
    for (const c of children) node.append(c);
    return node;
  }

  function choose(mediaDevices, options, first) {
    return new Promise((resolve, reject) => {
      const streams = [first];
      let done = false;

      const host = el('div', { id: 'multi-screen-share' });
      const root = host.attachShadow({ mode: 'open' });
      const list = el('div', { class: 'list' });
      const error = el('div', { class: 'error' });
      const shareBtn = el('button', { class: 'primary' });
      const layoutSel = el(
        'select',
        { title: 'Layout', onchange: () => saveLayout(layoutSel.value) },
        LAYOUTS.map(([value, label]) => el('option', { value, text: label })),
      );
      layoutSel.value = loadLayout();

      const addBtn = el('button', {
        class: 'add',
        text: '+ Add screen',
        onclick: async () => {
          error.textContent = '';
          addBtn.disabled = true;
          try {
            const s = await realGetDisplayMedia.call(mediaDevices, extraOptions(options));
            if (done) stopStream(s);
            else if (isDuplicate(s)) {
              stopStream(s);
              error.textContent = 'That display is already added. Pick a different one.';
            } else {
              streams.push(s);
              watch(s);
              render();
            }
          } catch (e) {
            if (e.name !== 'NotAllowedError') error.textContent = `Could not add screen: ${e.message}`;
          } finally {
            addBtn.disabled = false;
          }
        },
      });

      // The macOS picker doesn't mark displays that are already being shared,
      // so the same one can be picked twice. Chrome's capture labels
      // (e.g. "screen:69733632:0") identify the display or window.
      function sourceId(s) {
        const t = s.getVideoTracks()[0];
        return t.getSettings().deviceId || t.label || '';
      }

      function isDuplicate(s) {
        const id = sourceId(s);
        return id !== '' && streams.some((x) => x.getVideoTracks()[0].readyState === 'live' && sourceId(x) === id);
      }

      function watch(s) {
        s.getVideoTracks()[0].addEventListener('ended', () => {
          const i = streams.indexOf(s);
          if (i >= 0 && !done) {
            streams.splice(i, 1);
            if (streams.length === 0) cancel();
            else render();
          }
        });
      }

      function move(i, d) {
        const j = i + d;
        if (j < 0 || j >= streams.length) return;
        [streams[i], streams[j]] = [streams[j], streams[i]];
        render();
      }

      function render() {
        for (const v of list.querySelectorAll('video')) v.srcObject = null;
        list.replaceChildren(
          ...streams.map((s, i) => {
            const track = s.getVideoTracks()[0];
            const video = el('video', { muted: true, autoplay: true, playsInline: true });
            video.srcObject = new MediaStream([track]);
            return el('div', { class: 'card' }, [
              video,
              el('div', { class: 'label', text: `${i + 1}. ${track.label || 'Screen'}`, title: track.label }),
              el('div', { class: 'tools' }, [
                el('button', { text: '◀', title: 'Move left', disabled: i === 0, onclick: () => move(i, -1) }),
                el('button', {
                  text: '▶',
                  title: 'Move right',
                  disabled: i === streams.length - 1,
                  onclick: () => move(i, 1),
                }),
                el('button', {
                  text: '✕',
                  title: 'Remove',
                  onclick: () => {
                    streams.splice(i, 1);
                    stopStream(s);
                    if (streams.length === 0) cancel();
                    else render();
                  },
                }),
              ]),
            ]);
          }),
          addBtn,
        );
        shareBtn.textContent = streams.length === 1 ? 'Share 1 screen' : `Share ${streams.length} screens`;
        layoutSel.disabled = streams.length < 2;
      }

      function close() {
        done = true;
        for (const v of list.querySelectorAll('video')) v.srcObject = null;
        host.remove();
        window.removeEventListener('keydown', onKey, true);
      }

      function cancel() {
        if (done) return;
        close();
        streams.forEach(stopStream);
        reject(userCancelled());
      }

      function onKey(e) {
        if (e.key === 'Escape' && !e.isComposing) {
          e.stopPropagation();
          cancel();
        }
      }

      shareBtn.addEventListener('click', () => {
        saveLayout(layoutSel.value);
        close();
        resolve(streams.slice());
      });

      root.append(
        el('style', { text: CSS }),
        el('div', { class: 'panel', role: 'dialog', ariaLabel: 'Multi-screen share' }, [
          el('h2', { text: 'Share more than one screen?' }),
          el('p', {
            text: 'Click "+ Add screen" and choose another display in the screen picker. Screens are shown side by side as one presentation. Use the arrows to match your desk layout.',
          }),
          list,
          error,
          el('div', { class: 'row' }, [
            el('span', { text: 'Layout' }),
            layoutSel,
            el('span', { class: 'spacer' }),
            el('button', { text: 'Cancel', onclick: cancel }),
            shareBtn,
          ]),
        ]),
      );

      watch(first);
      render();
      window.addEventListener('keydown', onKey, true);
      (document.body || document.documentElement).append(host);
    });
  }

  // Exposed for tests only.
  window.__multiScreenShareLayout = computeLayout;
})();
