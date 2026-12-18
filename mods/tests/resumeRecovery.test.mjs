import { test } from 'node:test';
import assert from 'node:assert/strict';

const localStore = {};
globalThis.window = {
  location: { hash: '#/' },
  localStorage: localStore,
  addEventListener() {},
  dispatchEvent() {}
};
globalThis.document = {
  hidden: false,
  querySelector: () => ({ addEventListener() {} }),
  addEventListener() {}
};
globalThis.location = globalThis.window.location;
globalThis.CustomEvent = class {};

const { createResumeRecovery } = await import('../features/resumeRecovery.js');

function makeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k)
  };
}

function makeHarness(opts = {}) {
  let clock = opts.startClock || 100000;
  let reloads = 0;
  let savedPositions = [];
  let paused = false;
  let seekedTo = null;
  let enabled = opts.enabled !== false;
  const timers = new Map();
  let nextTimerId = 1;

  const doc = {
    hidden: false,
    addEventListener() {}
  };
  const win = { addEventListener() {} };
  const loc = {
    hash: opts.hash || '#/watch?v=abc123',
    reload() { reloads++; }
  };
  const video = {
    currentSrc: opts.hasVideo === false ? '' : 'blob:https://www.youtube.com/1',
    paused: opts.videoPaused || false,
    ended: false,
    readyState: opts.hasVideo === false ? 0 : 4,
    currentTime: opts.currentTime ?? 120,
    duration: opts.duration ?? 600,
    pause() { paused = true; this.paused = true; }
  };
  const player = {
    getVideoData: () => ({ video_id: opts.videoId ?? 'abc123' }),
    getCurrentTime: () => video.currentTime,
    getDuration: () => video.duration,
    getPlayerStateObject: () => ({ isPlaying: !video.paused, isBuffering: false }),
    pauseVideo() { paused = true; video.paused = true; },
    seekTo(t) { seekedTo = t; video.currentTime = t; }
  };
  const storage = makeStorage();

  const recovery = createResumeRecovery({
    doc,
    win,
    loc,
    storage,
    now: () => clock,
    setTimer: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, runAt: clock + ms });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
    isEnabled: () => enabled,
    savePosition: (id, t, d) => savedPositions.push({ id, t, d }),
    getPlayer: () => (opts.hasPlayer === false ? null : player),
    getVideo: () => (opts.hasVideo === false ? null : video)
  });

  return {
    recovery,
    doc,
    loc,
    video,
    player,
    storage,
    advance(ms) {
      clock += ms;
      for (const [id, t] of [...timers.entries()]) {
        if (clock >= t.runAt) {
          timers.delete(id);
          t.fn();
        }
      }
    },
    setEnabled(v) { enabled = v; },
    getReloads: () => reloads,
    getSavedPositions: () => savedPositions,
    wasPaused: () => paused,
    getSeekedTo: () => seekedTo
  };
}

test('hiding during playback pauses, saves position, and reloads on return', () => {
  const h = makeHarness({ currentTime: 145, duration: 600 });
  h.doc.hidden = true;
  h.recovery.handleVisibilityChange();

  assert.equal(h.wasPaused(), true);
  assert.equal(h.getSavedPositions().length, 1);
  assert.equal(h.getSavedPositions()[0].id, 'abc123');
  assert.equal(h.getSavedPositions()[0].t, 145);

  h.advance(10000);
  h.doc.hidden = false;
  h.recovery.handleVisibilityChange();

  assert.equal(h.getReloads(), 1);
  assert.equal(h.loc.hash, '#/watch?v=abc123');

  // After reload, player loads at t=0 and seeks back to 145s
  h.video.currentTime = 0;
  h.video.paused = false;
  const didSeek = h.recovery.applyPendingResumeSeek(h.player);
  assert.equal(didSeek, true);
  assert.equal(h.getSeekedTo(), 145);
});

test('brief visibility flicker under 1.5s does not reload', () => {
  const h = makeHarness({ currentTime: 90 });
  h.doc.hidden = true;
  h.recovery.handleVisibilityChange();
  h.advance(500);
  h.doc.hidden = false;
  h.recovery.handleVisibilityChange();

  assert.equal(h.getReloads(), 0);
});

test('reload cooldown prevents back-to-back reload loops', () => {
  const h = makeHarness({ currentTime: 90 });
  h.doc.hidden = true;
  h.recovery.handleVisibilityChange();
  h.advance(5000);
  h.doc.hidden = false;
  h.recovery.handleVisibilityChange();
  assert.equal(h.getReloads(), 1);

  // Second hide/show within 15s cooldown must not reload again
  h.doc.hidden = true;
  h.recovery.handleVisibilityChange();
  h.advance(3000);
  h.doc.hidden = false;
  h.recovery.handleVisibilityChange();
  assert.equal(h.getReloads(), 1);
});

test('returning to Home arms frozen-first-frame watchdog that recovers stuck video', () => {
  const h = makeHarness({ hash: '#/', hasVideo: false, videoId: null });
  h.doc.hidden = true;
  h.recovery.handleVisibilityChange();
  h.advance(10000);
  h.doc.hidden = false;
  h.recovery.handleVisibilityChange();
  assert.equal(h.getReloads(), 0);

  // Now user navigates to a video whose decoder freezes on frame 1 (t=0)
  const h2 = createResumeRecovery({
    doc: h.doc,
    win: { addEventListener() {} },
    loc: h.loc,
    storage: h.storage,
    now: () => 200000,
    setTimer: (fn) => { fn(); return 1; },
    clearTimer: () => {},
    isEnabled: () => true,
    savePosition: () => {},
    getPlayer: () => ({ getVideoData: () => ({ video_id: 'xyz789' }), getCurrentTime: () => 0, getDuration: () => 300 }),
    getVideo: () => ({ paused: false, ended: false, currentTime: 0, duration: 300 }),
    reloadPage: () => { h.loc._reloaded = true; }
  });
  h.loc.hash = '#/watch?v=xyz789';
  h.doc.hidden = true;
  // Simulate blur/focus arming watchdog without immediate reload
  h.doc.hidden = false;
  h2.handleBlur();
  // Create a controlled test with advancing clock for watchdog
  let nowVal = 200000;
  let timerFn = null;
  let watchdogReloads = 0;
  const fakeVideo = { paused: false, ended: false, currentTime: 0, duration: 300, currentSrc: '', readyState: 0 };
  const fakeLoc = { hash: '#/', reload() { watchdogReloads++; } };
  const r = createResumeRecovery({
    doc: { hidden: false },
    win: {},
    loc: fakeLoc,
    storage: makeStorage(),
    now: () => nowVal,
    setTimer: (fn) => { timerFn = fn; return 1; },
    clearTimer: () => { timerFn = null; },
    isEnabled: () => true,
    savePosition: () => {},
    getPlayer: () => ({ getVideoData: () => ({ video_id: 'xyz789' }), getCurrentTime: () => fakeVideo.currentTime, getDuration: () => 300 }),
    getVideo: () => fakeVideo
  });
  // Return from Netflix while on Home (no video playing)
  r.handleBlur();
  nowVal += 10000;
  r.handleFocus();
  // User opens a video; it freezes at currentTime = 0
  fakeLoc.hash = '#/watch?v=xyz789';
  r.armFreezeCheck();
  assert.ok(timerFn, 'watchdog timer should be scheduled');
  nowVal += 3500;
  timerFn();
  assert.equal(watchdogReloads, 1);
});

test('watchdog disarms without reloading when playback advances normally', () => {
  let nowVal = 300000;
  let timerFn = null;
  let watchdogReloads = 0;
  const fakeVideo = { paused: false, ended: false, currentTime: 0, duration: 300 };
  const fakeLoc = { hash: '#/watch?v=ok999', reload() { watchdogReloads++; } };
  const r = createResumeRecovery({
    doc: { hidden: false },
    win: {},
    loc: fakeLoc,
    storage: makeStorage(),
    now: () => nowVal,
    setTimer: (fn) => { timerFn = fn; return 1; },
    clearTimer: () => { timerFn = null; },
    isEnabled: () => true,
    savePosition: () => {},
    getPlayer: () => ({ getVideoData: () => ({ video_id: 'ok999' }), getCurrentTime: () => fakeVideo.currentTime, getDuration: () => 300 }),
    getVideo: () => fakeVideo
  });

  r.handleBlur();
  nowVal += 10000;
  r.handleFocus();
  r.armFreezeCheck();
  // Playback progresses normally to 3.2s
  fakeVideo.currentTime = 3.2;
  nowVal += 3500;
  timerFn();
  assert.equal(watchdogReloads, 0);
  assert.equal(r.getState().watchdogArmedUntil, 0);
});

test('disabled setting prevents any recovery reload', () => {
  const h = makeHarness({ enabled: false, currentTime: 100 });
  h.doc.hidden = true;
  h.recovery.handleVisibilityChange();
  h.advance(10000);
  h.doc.hidden = false;
  h.recovery.handleVisibilityChange();
  assert.equal(h.getReloads(), 0);
});
