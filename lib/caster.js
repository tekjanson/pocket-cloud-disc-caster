"use strict";

const { loadShared } = require("./shared-loader");
const mediaCore = loadShared("media-core");

const {
  secToHms,
  classifyNodeTarget,
  createTargetRegistry,
  createDriverSet,
  nodeRpc,
} = mediaCore;

const defaultRegistry = createTargetRegistry();
const defaultDrivers = createDriverSet();
let boundCoordinator = null;
let fallbackActiveCast = null;

function setCoordinator(coord) {
  boundCoordinator = coord;
}

function getActiveCast() {
  if (boundCoordinator) {
    const s = boundCoordinator.getActiveSession();
    if (s) {
      return {
        targetId: s.targetId,
        targetLabel: s.targetLabel,
        targetKind: s.targetKind,
        streamUrl: s.streamUrl,
        playerPageUrl: s.playerPageUrl,
        launchMode: s.launchMode,
        mediaTitle: s.media && s.media.title ? s.media.title : "Disc Stream",
        mediaKind: s.media && s.media.mediaKind ? s.media.mediaKind : "video",
        startedAt: s.startedAt,
        sessionId: s.sessionId,
      };
    }
    return null;
  }
  return fallbackActiveCast;
}

function clearActiveCast() {
  fallbackActiveCast = null;
}

async function castToTarget(targetId, streamUrl, { mediaTitle = "Disc Stream", mediaKind = "video", playerPageUrl = null } = {}) {
  const target = await defaultRegistry.getTarget(targetId);
  if (!target) throw new Error(`Unknown cast target '${targetId}'`);
  if (!target.online) throw new Error(`Target '${target.label}' is offline`);
  const drv = defaultDrivers.getDriver(target.kind);
  if (!drv) throw new Error(`Unsupported target kind '${target.kind}'`);
  const res = await drv.play(target, {
    streamUrl,
    media: { title: mediaTitle, mediaKind, timelineOwner: "source" },
    playerPageUrl,
    volume: 75,
  });
  fallbackActiveCast = {
    targetId: target.id,
    targetLabel: target.label,
    targetKind: target.kind,
    streamUrl,
    playerPageUrl,
    launchMode: res && res.launchMode ? res.launchMode : target.kind,
    mediaTitle,
    mediaKind,
    startedAt: new Date().toISOString(),
  };
  return { ok: true, activeCast: fallbackActiveCast };
}

async function controlTarget(targetId, action, params = {}) {
  const resolvedId = targetId || (getActiveCast() && getActiveCast().targetId);
  const target = await defaultRegistry.getTarget(resolvedId);
  if (!target) throw new Error(`Target '${resolvedId || "none"}' not found`);
  if (!target.online) throw new Error(`Target '${target.label}' is offline`);
  const drv = defaultDrivers.getDriver(target.kind);
  if (!drv) throw new Error(`Unsupported target kind '${target.kind}'`);
  if (action === "volume") return drv.setVolume(target, params);
  if (action === "stop") {
    const r = await drv.stop(target);
    if (fallbackActiveCast && fallbackActiveCast.targetId === target.id) fallbackActiveCast = null;
    return r;
  }
  if (action === "seek") return drv.seek(target, params);
  if (action === "pause") return drv.pause(target, params);
  if (action === "resume" || action === "play") return drv.resume(target, params);
  throw new Error(`Action '${action}' not supported on '${target.kind}' target`);
}

async function getLivePlaybackStatus(targetsList = null) {
  const curCast = getActiveCast();
  const targets = targetsList || (await defaultRegistry.getTargets().catch(() => []));
  let target = curCast ? targets.find((t) => t.id === curCast.targetId && t.online) : null;
  if (!target) target = targets.find((t) => t.kind === "kodi" && t.online) || null;
  if (!target) return { activeCast: curCast, playback: null };

  const drv = defaultDrivers.getDriver(target.kind);
  if (!drv || typeof drv.getStatus !== "function") return { activeCast: curCast, playback: null };
  try {
    const st = await drv.getStatus(target);
    if (st && st.playing && !curCast && st.file && /:(?:8095|8096)\//.test(st.file)) {
      fallbackActiveCast = {
        targetId: target.id,
        targetLabel: target.label,
        targetKind: target.kind,
        streamUrl: st.file,
        mediaTitle: st.title || "Disc Stream",
        mediaKind: st.file.endsWith(".mp3") ? "audio" : "video",
        startedAt: null,
      };
    }
    return {
      activeCast: getActiveCast(),
      playback: st ? { ...st, time: st.time || secToHms(st.positionSec || 0) } : null,
    };
  } catch {
    return {
      activeCast: curCast,
      playback: curCast ? { playing: true, targetId: target.id, targetLabel: target.label, targetKind: target.kind } : null,
    };
  }
}

module.exports = {
  extractMarkedJson: nodeRpc.extractMarkedJson,
  classifyNodeTarget,
  getTargets: (opts) => defaultRegistry.getTargets(opts),
  ensureKodiRunning: defaultDrivers.kodi.ensureKodiRunning,
  execOnNode: nodeRpc.execOnNode,
  httpNodeBridge: nodeRpc.httpNodeBridge,
  registerPlayerClient: defaultDrivers.browser.registerPlayerClient,
  pushPlayerCommand: defaultDrivers.browser.pushPlayerCommand,
  broadcastPlayerCommand: defaultDrivers.browser.broadcastPlayerCommand,
  recordPlayerHeartbeat: defaultDrivers.browser.recordPlayerHeartbeat,
  castToTarget,
  controlTarget,
  getLivePlaybackStatus,
  getActiveCast,
  clearActiveCast,
  setCoordinator,
  defaultRegistry,
  defaultDrivers,
};
