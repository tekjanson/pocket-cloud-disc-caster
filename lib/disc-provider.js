"use strict";

const path = require("path");
const disc = require("./disc");

function createDiscProvider({ port = 8095, streamPort = 8096, basePath = "/disc-caster" } = {}) {
  function getLanBase() {
    return `http://${disc.getLanIp()}:${port}${basePath}`;
  }

  async function buildDiscMediaItem(options = {}) {
    const discInfo = await disc.inspectDisc(false, { waitDetails: !options.title });
    if (!discInfo.present) {
      throw new Error("No disc inserted in the MacBook Pro SuperDrive.");
    }
    const selTitle = discInfo.kind === "dvd" ? (options.title ? parseInt(options.title, 10) : discInfo.selectedTitle || 1) : null;
    const identity = disc.computeDiscIdentity(discInfo);
    const mediaId = discInfo.kind === "dvd" ? disc.computeTitleMediaId(discInfo, selTitle) : identity.mediaId;
    const titleObj = discInfo.kind === "dvd" && Array.isArray(discInfo.titles)
      ? discInfo.titles.find((t) => Number(t.number) === Number(selTitle))
      : null;
    const durationSec = titleObj ? disc.parseLengthToSec(titleObj.length) : identity.durationSec || 0;

    return {
      discInfo,
      media: {
        mediaId,
        containerId: identity.containerId,
        provider: "disc-caster",
        mediaKind: discInfo.kind === "cd" ? "audio" : "video",
        sourceKind: "live-disc",
        timelineOwner: "source",
        title: discInfo.label || (discInfo.kind === "cd" ? "Audio CD" : "Disc Stream"),
        subtitle: discInfo.kind === "dvd" ? `Title ${selTitle} · ${(options.audioLang || "en").toUpperCase()}` : "Audio CD",
        trackNumber: selTitle,
        durationSec,
        metadata: {
          discKind: discInfo.kind,
          title: selTitle,
          audioLang: options.audioLang || "en",
          bitrate: options.bitrate || 2200,
          chapters: titleObj ? titleObj.chapters : null,
          fingerprint: identity.fingerprint,
        },
      },
    };
  }

  function buildFileMediaItem(fileRel) {
    const cleanRel = String(fileRel || "").replace(/^\/+/, "");
    const id = disc.computeFileIdentity(cleanRel);
    const title = path.basename(cleanRel);
    const isAudio = /\.(?:flac|mp3|wav)$/i.test(title);
    return {
      mediaId: id.mediaId,
      containerId: id.containerId,
      provider: "disc-caster",
      mediaKind: isAudio ? "audio" : "video",
      sourceKind: "file",
      timelineOwner: "target",
      title,
      subtitle: id.containerId !== "dir:root" ? id.containerId.slice(4) : "MediaRips",
      durationSec: 0,
      metadata: {
        fileRel: cleanRel,
      },
    };
  }

  async function preparePlayback({ media, target, resumeFromSec = 0, options = {} }) {
    const lanIp = disc.getLanIp();
    const playerPageUrl = `http://${lanIp}:${port}${basePath}/player?device=${encodeURIComponent(target.id)}&autoplay=1`;

    if (media.sourceKind === "file" || (options.source === "file" && options.fileRel)) {
      const fileRel = (media.metadata && media.metadata.fileRel) || options.fileRel;
      const encoded = String(fileRel).split("/").map(encodeURIComponent).join("/");
      const streamUrl = `${getLanBase()}/media/${encoded}`;
      return {
        streamUrl,
        streamUrlRel: `${basePath}/media/${encoded}`,
        playerPageUrl,
        media,
        reusedStream: false,
        supportsQuality: false,
        capabilities: {
          seek: true,
          pause: true,
          chapters: false,
          tracks: false,
          rate: false,
          volume: Boolean(target.supportsVolume),
          quality: false,
          handoff: true,
        },
      };
    }

    const discInfo = await disc.inspectDisc(false, { waitDetails: !(options.title || (media.metadata && media.metadata.title)) });
    if (!discInfo.present) {
      throw new Error("No disc inserted in the MacBook Pro SuperDrive.");
    }
    const wantsHls = target.playerStreamKind === "hls" && discInfo.kind === "dvd";
    const transcode = wantsHls
      ? true
      : typeof options.transcode === "boolean"
        ? options.transcode
        : Boolean(target.requiresTranscode);

    const reqTitle = options.title || (media.metadata && media.metadata.title) || discInfo.selectedTitle || 1;
    const reqLang = options.audioLang || (media.metadata && media.metadata.audioLang) || "en";
    const reqBitrate = options.bitrate || (media.metadata && media.metadata.bitrate) || null;
    const restart = Boolean(options.restart);

    // On target-switch handoff, reuse existing live stream if already running at current position
    const existing = disc.readStreamState();
    let streamResult;
    if (options.reuseIfCompatible && existing.running && existing.type === discInfo.kind) {
      if (wantsHls && !existing.hlsReady) {
        await disc.waitForHlsPlaylist(24000);
      }
      streamResult = { ok: true, reused: true, stream: disc.readStreamState() };
    } else {
      streamResult = await disc.startLiveStream({
        kind: discInfo.kind,
        title: reqTitle,
        audioLang: reqLang,
        transcode,
        bitrate: reqBitrate,
        port: streamPort,
        restart,
        waitForHls: wantsHls,
        startTimeSec: resumeFromSec,
      });
    }

    const streamUrl = wantsHls && streamResult.stream.hlsUrl ? streamResult.stream.hlsUrl : streamResult.stream.url;
    const streamUrlRel = discInfo.kind === "cd" ? `${basePath}/live-audio` : `${basePath}/hls/stream.m3u8`;

    return {
      streamUrl,
      streamUrlRel,
      playerPageUrl,
      media,
      reusedStream: Boolean(streamResult.reused),
      streamMeta: streamResult.stream,
      supportsQuality: discInfo.kind === "dvd",
      capabilities: {
        seek: true,
        pause: true,
        chapters: discInfo.kind === "dvd",
        tracks: discInfo.kind === "cd",
        rate: true,
        volume: Boolean(target.supportsVolume),
        quality: discInfo.kind === "dvd",
        handoff: true,
      },
    };
  }

  return {
    buildDiscMediaItem,
    buildFileMediaItem,
    preparePlayback,
    controlSource: (action, params) => disc.controlSource(action, params),
    getSourceStatus: () => disc.getSourceStatus(),
    stopSource: () => disc.stopLiveStream(),
    getHlsMarker: () => disc.getHlsMarker(),
  };
}

module.exports = {
  createDiscProvider,
};
