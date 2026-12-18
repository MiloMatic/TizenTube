// Recover from Samsung Tizen hardware video decoder lockups after switching apps
// (e.g. YouTube -> Netflix -> back to TizenTube in TizenBrew).
//
// On Tizen TVs (especially Tizen 4.0 / Chromium 56), another native app such as Netflix
// claims the TV's single hardware media decoder when TizenBrew goes to the background.
// Returning leaves Chromium's MSE <video> pipeline dead: black screen on the active
// video, broken Home previews, and newly opened videos frozen on the first frame.
//
// This module handles both sides of the lifecycle:
// 1. On hide: saves the exact playback position and pauses the player cleanly.
// 2. On return: reloads the page cleanly (with a strict reload-loop cooldown) if a video
//    was open, and arms a frozen-first-frame watchdog for the next playback attempt.
//    After a recovery reload, playback automatically seeks back to the saved position.

import { configRead } from '../config.js';
import { onPlayer } from '../utils/Player.js';
import { rememberPosition } from './resumePosition.js';

const LAST_RELOAD_KEY = 'tt-recovery-last-reload';
const RESUME_AFTER_RELOAD_KEY = 'tt-recovery-resume';

const MIN_HIDDEN_MS = 1500;
const MIN_BLUR_MS = 5000;
const RELOAD_COOLDOWN_MS = 15000;
const WATCHDOG_ARM_WINDOW_MS = 90000;
const WATCHDOG_FREEZE_MS = 3500;
const RESUME_MAX_AGE_MS = 60000;

function safeStorageGet(storage, key) {
  try {
    return storage ? storage.getItem(key) : null;
  } catch (_) {
    return null;
  }
}

function safeStorageSet(storage, key, value) {
  try {
    if (storage) storage.setItem(key, value);
  } catch (_) { }
}

function safeStorageRemove(storage, key) {
  try {
    if (storage) storage.removeItem(key);
  } catch (_) { }
}

export function createResumeRecovery(deps) {
  const {
    doc,
    win,
    loc,
    storage,
    now = () => Date.now(),
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id),
    isEnabled = () => configRead('enableResumeRecovery') !== false,
    savePosition = rememberPosition,
    getPlayer = () => (doc && doc.querySelector ? doc.querySelector('.html5-video-player') : null),
    getVideo = () => (doc && doc.querySelector ? doc.querySelector('video') : null),
    reloadPage = () => {
      if (loc && typeof loc.reload === 'function') loc.reload();
    }
  } = deps;

  let hiddenAt = 0;
  let blurAt = 0;
  let hadActiveVideoOnHide = false;
  let savedOnHide = null;
  let watchdogArmedUntil = 0;
  let watchdogTimer = null;

  function isDocHidden() {
    return Boolean(doc && (doc.hidden || doc.webkitHidden));
  }

  function isWatchHash() {
    const hash = (loc && typeof loc.hash === 'string') ? loc.hash : '';
    return hash.indexOf('/watch') !== -1 || hash.indexOf('v=') !== -1;
  }

  function extractVideoIdFromHash() {
    const hash = (loc && typeof loc.hash === 'string') ? loc.hash : '';
    const match = hash.match(/[?&]v=([^&]+)/);
    return match ? decodeURIComponent(match[1]) : null;
  }

  function readPlaybackState() {
    const player = getPlayer();
    const video = getVideo();
    let videoId = null;
    try {
      const data = player && typeof player.getVideoData === 'function' ? player.getVideoData() : null;
      videoId = (data && data.video_id) || extractVideoIdFromHash();
    } catch (_) {
      videoId = extractVideoIdFromHash();
    }

    let time = NaN;
    let duration = NaN;
    try {
      if (player && typeof player.getCurrentTime === 'function') time = player.getCurrentTime();
    } catch (_) { }
    if (!isFinite(time) && video) time = video.currentTime;

    try {
      if (player && typeof player.getDuration === 'function') duration = player.getDuration();
    } catch (_) { }
    if (!isFinite(duration) && video) duration = video.duration;

    return { player, video, videoId, time, duration };
  }

  function canReloadNow() {
    const lastRaw = safeStorageGet(storage, LAST_RELOAD_KEY);
    const last = Number(lastRaw) || 0;
    return now() - last >= RELOAD_COOLDOWN_MS;
  }

  function clearWatchdog() {
    if (watchdogTimer !== null) {
      clearTimer(watchdogTimer);
      watchdogTimer = null;
    }
  }

  function performRecoveryReload(snapshot) {
    if (!isEnabled() || !canReloadNow()) return false;
    clearWatchdog();
    watchdogArmedUntil = 0;

    const info = snapshot || readPlaybackState();
    if (info && info.videoId && isFinite(info.time) && info.time >= 5) {
      try {
        savePosition(info.videoId, info.time, info.duration);
      } catch (_) { }
      safeStorageSet(storage, RESUME_AFTER_RELOAD_KEY, JSON.stringify({
        videoId: info.videoId,
        time: Math.floor(info.time),
        ts: now()
      }));
      if (loc && typeof loc.hash === 'string' && isWatchHash()) {
        try {
          loc.hash = `#/watch?v=${encodeURIComponent(info.videoId)}`;
        } catch (_) { }
      }
    }

    safeStorageSet(storage, LAST_RELOAD_KEY, String(now()));
    reloadPage();
    return true;
  }

  function onHide() {
    if (!isEnabled() || hiddenAt) return;
    hiddenAt = now();
    clearWatchdog();

    const state = readPlaybackState();
    const { player, video, videoId, time, duration } = state;
    const onWatch = isWatchHash();
    hadActiveVideoOnHide = Boolean(
      onWatch || (video && (video.currentSrc || !video.paused || video.readyState > 0))
    );
    savedOnHide = videoId ? { videoId, time, duration } : null;

    if (videoId && isFinite(time) && time >= 5) {
      try {
        savePosition(videoId, time, duration);
      } catch (_) { }
    }

    // Release active playback cleanly before the OS hands the hardware decoder to another app.
    try {
      if (player && typeof player.pauseVideo === 'function') player.pauseVideo();
    } catch (_) { }
    try {
      if (video && typeof video.pause === 'function' && !video.paused) video.pause();
    } catch (_) { }
  }

  function onVisible() {
    if (!isEnabled() || !hiddenAt) return;
    const elapsed = now() - hiddenAt;
    const shouldReloadImmediately = hadActiveVideoOnHide;
    const snapshot = savedOnHide;

    hiddenAt = 0;
    hadActiveVideoOnHide = false;
    savedOnHide = null;

    if (elapsed < MIN_HIDDEN_MS) return;

    if (shouldReloadImmediately && performRecoveryReload(snapshot)) {
      return;
    }

    // If we returned to Home (or reload was on cooldown), watch the next playback attempt
    // in case the hardware decoder froze on the first frame.
    watchdogArmedUntil = now() + WATCHDOG_ARM_WINDOW_MS;
  }

  function handleVisibilityChange() {
    if (isDocHidden()) onHide();
    else onVisible();
  }

  function handleBlur() {
    if (!isEnabled() || isDocHidden() || blurAt) return;
    blurAt = now();
  }

  function handleFocus() {
    if (!isEnabled() || !blurAt) return;
    const elapsed = now() - blurAt;
    blurAt = 0;
    if (elapsed >= MIN_BLUR_MS) {
      // Passive safety net if the TV fired blur/focus instead of visibilitychange.
      watchdogArmedUntil = now() + WATCHDOG_ARM_WINDOW_MS;
    }
  }

  function armFreezeCheck() {
    if (!isEnabled()) return;
    if (!watchdogArmedUntil || now() > watchdogArmedUntil) {
      watchdogArmedUntil = 0;
      return;
    }
    if (!isWatchHash() || isDocHidden()) return;

    const { video } = readPlaybackState();
    if (!video || video.paused || video.ended) return;

    const startTime = Number(video.currentTime) || 0;
    clearWatchdog();
    watchdogTimer = setTimer(() => {
      watchdogTimer = null;
      if (!isEnabled() || isDocHidden() || !isWatchHash()) return;
      const current = readPlaybackState();
      const v = current.video;
      if (!v || v.paused || v.ended) return;
      const currentTime = Number(v.currentTime) || 0;
      if (currentTime > startTime + 0.5) {
        // Decoder is healthy and advancing normally.
        watchdogArmedUntil = 0;
        return;
      }
      if (currentTime <= startTime + 0.15) {
        performRecoveryReload(current);
      }
    }, WATCHDOG_FREEZE_MS);
  }

  function applyPendingResumeSeek(player) {
    if (!isEnabled()) return false;
    const raw = safeStorageGet(storage, RESUME_AFTER_RELOAD_KEY);
    if (!raw) return false;

    let pending;
    try {
      pending = JSON.parse(raw);
    } catch (_) {
      safeStorageRemove(storage, RESUME_AFTER_RELOAD_KEY);
      return false;
    }

    if (!pending || !pending.videoId || !isFinite(pending.time) || now() - (pending.ts || 0) > RESUME_MAX_AGE_MS) {
      safeStorageRemove(storage, RESUME_AFTER_RELOAD_KEY);
      return false;
    }

    const state = readPlaybackState();
    if (state.videoId !== pending.videoId) return false;

    const targetPlayer = player || state.player;
    const playerState = targetPlayer && typeof targetPlayer.getPlayerStateObject === 'function'
      ? targetPlayer.getPlayerStateObject()
      : null;
    const ready = (isFinite(state.duration) && state.duration > 0) ||
      Boolean(playerState && (playerState.isPlaying || playerState.isBuffering));
    if (!ready) return false;

    const currentTime = isFinite(state.time) ? state.time : 0;
    if (currentTime >= pending.time - 3) {
      safeStorageRemove(storage, RESUME_AFTER_RELOAD_KEY);
      return false;
    }

    try {
      if (targetPlayer && typeof targetPlayer.seekTo === 'function') {
        targetPlayer.seekTo(pending.time, true);
      } else if (state.video) {
        state.video.currentTime = pending.time;
      }
      safeStorageRemove(storage, RESUME_AFTER_RELOAD_KEY);
      return true;
    } catch (_) {
      return false;
    }
  }

  function attachPlayer(player) {
    if (!player || typeof player.addEventListener !== 'function') return;
    const onState = () => {
      applyPendingResumeSeek(player);
      const state = typeof player.getPlayerStateObject === 'function' ? player.getPlayerStateObject() : null;
      if (state && (state.isPlaying || state.isBuffering)) {
        armFreezeCheck();
      }
    };
    player.addEventListener('onStateChange', onState);
    onState();
  }

  function start() {
    if (doc && typeof doc.addEventListener === 'function') {
      doc.addEventListener('visibilitychange', handleVisibilityChange);
      doc.addEventListener('webkitvisibilitychange', handleVisibilityChange);
    }
    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('pagehide', onHide);
      win.addEventListener('pageshow', onVisible);
      win.addEventListener('blur', handleBlur);
      win.addEventListener('focus', handleFocus);
    }
  }

  return {
    start,
    attachPlayer,
    handleVisibilityChange,
    handleBlur,
    handleFocus,
    armFreezeCheck,
    applyPendingResumeSeek,
    getState: () => ({ hiddenAt, watchdogArmedUntil })
  };
}

const recovery = createResumeRecovery({
  doc: typeof document !== 'undefined' ? document : null,
  win: typeof window !== 'undefined' ? window : null,
  loc: typeof location !== 'undefined' ? location : null,
  storage: typeof window !== 'undefined' && typeof window.sessionStorage !== 'undefined' ? window.sessionStorage : null
});

recovery.start();
onPlayer((player) => recovery.attachPlayer(player));
