"use strict";

const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const disc = require("./lib/disc");
const caster = require("./lib/caster");
const analyzer = require("./lib/analyzer");
const { createDiscProvider } = require("./lib/disc-provider");
const { loadShared } = require("./lib/shared-loader");

const eventBus = loadShared("event-bus");
const mediaCore = loadShared("media-core");
const appKit = loadShared("app-kit");

const PORT = parseInt(process.env.PORT || "8095", 10) || 8095;
const STREAM_PORT = parseInt(process.env.STREAM_PORT || "8096", 10) || 8096;
const PUBLIC_DIR = path.join(__dirname, "public");
const VENDOR_DIR = path.join(PUBLIC_DIR, "vendor");
const PKG_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version || "1.0.0";
  } catch {
    return "1.0.0";
  }
})();

const normalizeBasePath = appKit.normalizeBasePath;
const BASE_PATH = normalizeBasePath(process.env.BASE_PATH || "/disc-caster");

const MIME_TYPES = {
  ...appKit.MIME_TYPES,
  ".flac": "audio/flac",
  ".m3u": "audio/x-mpegurl; charset=utf-8",
  ".vob": "video/mp2t",
  ".mp4": "video/mp4",
  ".mkv": "video/x-matroska",
  ".iso": "application/octet-stream",
};

function sendJson(res, status, data) {
  return appKit.sendJson(res, status, data);
}

async function readJsonBody(req) {
  try {
    return await appKit.readJsonBody(req, 1048576);
  } catch (err) {
    if (err && /exceeded/.test(err.message)) throw err;
    return {};
  }
}

function stripBasePath(pathname) {
  return appKit.stripBasePath(pathname, BASE_PATH);
}

function getAppBaseUrl(req) {
  const fwdHost = req && req.headers && req.headers["x-forwarded-host"];
  const host = fwdHost || (req && req.headers && req.headers.host) || `${disc.getLanIp()}:${PORT}`;
  return `http://${host}${BASE_PATH}`;
}

function serveSafeStaticFile(req, res, rootDir, rawRel, { cors = false, keepAlive = false } = {}) {
  let rel;
  try {
    rel = rawRel
      .split("/")
      .filter((seg) => seg.length > 0)
      .map((seg) => decodeURIComponent(seg))
      .join(path.sep);
  } catch {
    res.writeHead(400);
    return res.end("Bad path");
  }
  if (!rel || rel.includes("..")) {
    res.writeHead(403);
    return res.end("Forbidden");
  }
  const resolvedRoot = path.resolve(rootDir);
  const full = path.resolve(resolvedRoot, rel);
  if (full !== resolvedRoot && !full.startsWith(resolvedRoot + path.sep)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }
  let st;
  try {
    st = fs.statSync(full);
    if (!st.isFile()) {
      res.writeHead(404);
      return res.end("Not found");
    }
  } catch {
    res.writeHead(404);
    return res.end("Not found");
  }

  const ext = path.extname(full).toLowerCase();
  const contentType = MIME_TYPES[ext] || "application/octet-stream";
  const headers = {
    "Content-Type": contentType,
    "Content-Length": String(st.size),
    "Cache-Control": ext === ".js" ? "public, max-age=3600" : "no-store",
  };
  if (cors) headers["Access-Control-Allow-Origin"] = "*";
  if (keepAlive) {
    headers.Connection = "keep-alive";
    headers["Keep-Alive"] = "timeout=30";
  }
  res.writeHead(200, headers);
  if (req.method === "HEAD") return res.end();
  return fs.createReadStream(full).pipe(res);
}

function serveMediaFile(req, res, encodedRel) {
  let rel;
  try {
    rel = encodedRel
      .split("/")
      .filter((seg) => seg.length > 0)
      .map((seg) => decodeURIComponent(seg))
      .join(path.sep);
  } catch {
    res.writeHead(400);
    return res.end("Bad path");
  }
  const full = path.resolve(disc.MEDIA_ROOT, rel);
  if (full !== disc.MEDIA_ROOT && !full.startsWith(disc.MEDIA_ROOT + path.sep)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }
  let st;
  try {
    st = fs.statSync(full);
    if (!st.isFile()) {
      res.writeHead(404);
      return res.end("Not found");
    }
  } catch {
    res.writeHead(404);
    return res.end("Not found");
  }

  const ext = path.extname(full).toLowerCase();
  const contentType = MIME_TYPES[ext] || "application/octet-stream";
  const total = st.size;
  const rangeHdr = req.headers.range;

  if (rangeHdr) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHdr).trim());
    if (!m) {
      res.writeHead(416, { "Content-Range": `bytes */${total}` });
      return res.end();
    }
    let start = m[1] ? parseInt(m[1], 10) : 0;
    let end = m[2] ? parseInt(m[2], 10) : total - 1;
    if (!m[1] && m[2]) {
      const suffix = parseInt(m[2], 10);
      start = Math.max(0, total - suffix);
      end = total - 1;
    }
    if (start >= total || end >= total || start > end) {
      res.writeHead(416, { "Content-Range": `bytes */${total}` });
      return res.end();
    }
    res.writeHead(206, {
      "Content-Type": contentType,
      "Content-Range": `bytes ${start}-${end}/${total}`,
      "Content-Length": String(end - start + 1),
      "Accept-Ranges": "bytes",
    });
    if (req.method === "HEAD") return res.end();
    return fs.createReadStream(full, { start, end }).pipe(res);
  }

  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": String(total),
    "Accept-Ranges": "bytes",
  });
  if (req.method === "HEAD") return res.end();
  return fs.createReadStream(full).pipe(res);
}

function createAppServer(opts = {}) {
  const disableMqtt = Boolean(opts.disableMqtt || process.env.DISABLE_MQTT === "1");
  const nodeId = opts.nodeId || process.env.NODE_ID || os.hostname().replace(/\.local$/i, "");

  const bus = disableMqtt
    ? null
    : opts.bus ||
      eventBus.createBusClient({
        app: "disc-caster",
        instanceId: nodeId,
        nodeId,
        version: PKG_VERSION,
        url: `http://${disc.getLanIp()}:${PORT}${BASE_PATH}/`,
        capabilities: ["dvd", "cd", "rip", "cast", "hls", "resume"],
        primaryHost: process.env.MQTT_HOST || undefined,
        fallbackHost: process.env.MQTT_FALLBACK_HOST || undefined,
        port: parseInt(process.env.MQTT_PORT || "1883", 10) || 1883,
        clusterAgentUrl: process.env.CLUSTER_AGENT_URL || "http://127.0.0.1:8080",
        clusterToken: process.env.CLUSTER_TOKEN || "",
        autoDiscover: opts.autoDiscover !== false,
      });

  const progressStore =
    opts.progressStore ||
    mediaCore.createProgressStore({
      provider: "disc-caster",
      storePath: opts.progressStorePath || null,
      bus,
    });

  const targetRegistry =
    opts.targetRegistry ||
    mediaCore.createTargetRegistry({
      bus,
    });

  const drivers = opts.drivers || mediaCore.createDriverSet();
  const discProvider = opts.discProvider || createDiscProvider({ port: PORT, streamPort: STREAM_PORT, basePath: BASE_PATH });

  const sseClients = new Set();
  function broadcastUiEvent(event, payload) {
    if (!sseClients.size) return;
    const msg = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(msg);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  const coordinator =
    opts.coordinator ||
    mediaCore.createMediaCoordinator({
      provider: discProvider,
      providerId: "disc-caster",
      instanceId: nodeId,
      nodeId,
      bus,
      progressStore,
      targetRegistry,
      drivers,
      onChange: (ev) => {
        broadcastUiEvent("session", {
          kind: ev.kind,
          session: ev.session,
          recentProgress: progressStore.listRecent({ limit: 12 }),
        });
      },
    });

  caster.setCoordinator(coordinator);

  if (bus && typeof bus.start === "function" && !opts.bus) {
    bus.start();
    bus.on("status", (st) => broadcastUiEvent("mqtt", st));
  }

  // Disc presence watcher for normalized disc_inserted / disc_ejected events
  let lastDiscKey = null;
  let discWatcherTimer = null;
  if (!opts.disableDiscWatcher && require.main === module) {
    discWatcherTimer = setInterval(async () => {
      try {
        const info = await disc.inspectDisc(false, { waitDetails: false });
        const key = info && info.present && info.identity ? info.identity.containerId : null;
        if (key !== lastDiscKey) {
          const prev = lastDiscKey;
          lastDiscKey = key;
          if (key && bus) {
            bus.emitEvent("media", "disc_inserted", {
              actor: "user",
              entityId: info.identity.mediaId,
              summary: `Inserted ${info.kind.toUpperCase()}: ${info.label}`,
              data: { kind: info.kind, label: info.label, identity: info.identity },
            });
          } else if (prev && !key && bus) {
            bus.emitEvent("media", "disc_ejected", {
              actor: "user",
              entityId: prev,
              summary: `Disc removed (${prev})`,
              data: { containerId: prev },
            });
          }
          broadcastUiEvent("disc", { disc: info });
        }
      } catch {}
    }, 10000);
    if (typeof discWatcherTimer.unref === "function") discWatcherTimer.unref();
  }

  function buildResumeCandidate(discInfo, selectedTitle = null) {
    if (!discInfo || !discInfo.present || !discInfo.identity) return null;
    const targetTitle = selectedTitle || discInfo.selectedTitle || 1;
    const titleMediaId = discInfo.kind === "dvd"
      ? disc.computeTitleMediaId(discInfo, targetTitle)
      : discInfo.identity.mediaId;

    let off = progressStore.getResumeOffset(titleMediaId);
    if (!off.resumable && discInfo.identity.containerId) {
      const cont = progressStore.getContainerProgress(discInfo.identity.containerId);
      if (cont && cont.lastMediaId) {
        const contOff = progressStore.getResumeOffset(cont.lastMediaId);
        if (contOff.resumable) off = contOff;
      }
    }
    if (!off.resumable || !off.record) return null;
    return {
      ...off.record,
      resumeSec: off.resumeSec,
    };
  }

  function enrichFilesWithProgress(files) {
    return (files || []).map((f) => {
      const rec = f.mediaId ? progressStore.getProgress(f.mediaId) : null;
      return rec
        ? {
            ...f,
            progress: {
              positionSec: rec.positionSec,
              durationSec: rec.durationSec,
              progressPct: rec.progressPct,
              completed: rec.completed,
              lastTargetId: rec.lastTargetId,
              updatedAt: rec.updatedAt,
            },
          }
        : f;
    });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url || "/", `http://127.0.0.1:${PORT}`);
      if (BASE_PATH && u.pathname === BASE_PATH) {
        res.writeHead(302, { Location: `${BASE_PATH}/${u.search || ""}` });
        return res.end();
      }
      const p = stripBasePath(u.pathname);
      const lanIp = disc.getLanIp();
      const appBaseUrl = getAppBaseUrl(req);

      if ((p === "/" || p === "/index.html") && req.method === "GET") {
        let html = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8");
        html = html.replace(/__BASE_PATH__/g, JSON.stringify(BASE_PATH));
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        return res.end(html);
      }

      if ((p === "/player" || p === "/player.html") && req.method === "GET") {
        let html = fs.readFileSync(path.join(PUBLIC_DIR, "player.html"), "utf8");
        html = html.replace(/__BASE_PATH__/g, JSON.stringify(BASE_PATH));
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        return res.end(html);
      }

      if (p.startsWith("/shared-ui/") && (req.method === "GET" || req.method === "HEAD")) {
        return appKit.serveSharedUiAsset(__dirname, p.slice("/shared-ui/".length), res, req);
      }

      if (p.startsWith("/vendor/") && (req.method === "GET" || req.method === "HEAD")) {
        return serveSafeStaticFile(req, res, VENDOR_DIR, p.slice("/vendor/".length));
      }

      if (p === "/hls/stream.m3u8" && (req.method === "GET" || req.method === "HEAD")) {
        let raw = null;
        try {
          raw = fs.readFileSync(path.join(disc.HLS_DIR, "stream.m3u8"), "utf8");
        } catch {}
        if (!raw) {
          res.writeHead(404);
          return res.end("Not found");
        }
        const filtered = disc.filterValidHlsPlaylist(raw, disc.HLS_DIR);
        if (filtered.validCount === 0) {
          res.writeHead(404);
          return res.end("Stream warming up");
        }
        const buf = Buffer.from(filtered.text, "utf8");
        res.writeHead(200, {
          "Content-Type": MIME_TYPES[".m3u8"],
          "Content-Length": String(buf.length),
          "Cache-Control": "no-store",
          "Access-Control-Allow-Origin": "*",
          Connection: "keep-alive",
          "Keep-Alive": "timeout=30",
        });
        if (req.method === "HEAD") return res.end();
        return res.end(buf);
      }

      if (p.startsWith("/hls/") && (req.method === "GET" || req.method === "HEAD")) {
        return serveSafeStaticFile(req, res, disc.HLS_DIR, p.slice("/hls/".length), { cors: true, keepAlive: true });
      }

      if (p === "/live-audio" && (req.method === "GET" || req.method === "HEAD")) {
        const proxyReq = http.request(
          { hostname: "127.0.0.1", port: STREAM_PORT, path: "/stream.mp3", method: req.method, timeout: 0 },
          (proxyRes) => {
            res.writeHead(proxyRes.statusCode || 200, {
              "Content-Type": proxyRes.headers["content-type"] || "audio/mpeg",
              "Cache-Control": "no-store",
              "Access-Control-Allow-Origin": "*",
            });
            if (req.method === "HEAD") return res.end();
            proxyRes.pipe(res);
          }
        );
        proxyReq.on("error", () => {
          if (!res.headersSent) {
            res.writeHead(502);
            res.end("Audio stream unavailable");
          }
        });
        req.on("close", () => proxyReq.destroy());
        return proxyReq.end();
      }

      if (p === "/api/health" && req.method === "GET") {
        return sendJson(res, 200, {
          ok: true,
          app: "disc-caster",
          version: PKG_VERSION,
          port: PORT,
          basePath: BASE_PATH,
          mqtt: bus ? { connected: bus.getSnapshot().connected, host: bus.getSnapshot().activeHost } : { connected: false, disabled: true },
        });
      }

      if (p === "/api/events" && req.method === "GET") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-store",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        sseClients.add(res);
        res.write("retry: 3000\n\n");
        res.write(
          `event: hello\ndata: ${JSON.stringify({
            sessions: coordinator.getSessions(),
            recentProgress: progressStore.listRecent({ limit: 12 }),
            mqtt: bus ? bus.getSnapshot() : { connected: false, disabled: true },
          })}\n\n`
        );
        const ping = setInterval(() => {
          try {
            res.write(": ping\n\n");
          } catch {}
        }, 15000);
        if (typeof ping.unref === "function") ping.unref();
        req.on("close", () => {
          clearInterval(ping);
          sseClients.delete(res);
        });
        return;
      }

      if (p === "/api/analyzer/payload" && (req.method === "GET" || req.method === "HEAD")) {
        const reqBytes = parseInt(u.searchParams.get("bytes") || "1048576", 10) || 1048576;
        const total = Math.max(65536, Math.min(4194304, reqBytes));
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(total),
          "Cache-Control": "no-store",
          Connection: "keep-alive",
        });
        if (req.method === "HEAD") return res.end();
        const chunk = Buffer.alloc(65536, 0x55);
        let sent = 0;
        const pushChunk = () => {
          while (sent < total) {
            const slice = total - sent >= chunk.length ? chunk : chunk.subarray(0, total - sent);
            sent += slice.length;
            if (!res.write(slice)) {
              return res.once("drain", pushChunk);
            }
          }
          return res.end();
        };
        return pushChunk();
      }

      if (p === "/api/analyzer" && req.method === "GET") {
        const targetId = u.searchParams.get("targetId") || null;
        const probeSpeed = u.searchParams.get("probeSpeed") === "1" || u.searchParams.get("probeSpeed") === "true";
        const report = await analyzer.runAnalysis({
          targetId,
          probeSpeed,
          lanIp,
          port: PORT,
          basePath: BASE_PATH,
        });
        return sendJson(res, 200, report);
      }

      if (p === "/api/player/events" && req.method === "GET") {
        const deviceId = String(u.searchParams.get("device") || "browser").trim() || "browser";
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-store",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        const stream = disc.readStreamState();
        const curCast = caster.getActiveCast();
        const streamUrl = stream.running
          ? (stream.type === "cd" ? `${BASE_PATH}/live-audio` : (stream.hlsRelativeUrl || `${BASE_PATH}/hls/stream.m3u8`))
          : null;
        return drivers.browser.registerPlayerClient(deviceId, res, {
          deviceId,
          stream,
          streamUrl,
          activeCast: curCast,
          session: coordinator.getActiveSession(),
        });
      }

      if (p === "/api/player/heartbeat" && req.method === "POST") {
        const body = await readJsonBody(req);
        const deviceId = String(body.deviceId || "browser").trim();
        drivers.browser.recordPlayerHeartbeat(deviceId, body);
        return sendJson(res, 200, { ok: true });
      }

      if (p === "/api/media/sessions" && req.method === "GET") {
        return sendJson(res, 200, { ok: true, sessions: coordinator.getSessions() });
      }

      if (p === "/api/media/progress" && req.method === "GET") {
        const includeCompleted = u.searchParams.get("all") === "1";
        return sendJson(res, 200, {
          ok: true,
          recent: progressStore.listRecent({ limit: 40, includeCompleted }),
        });
      }

      if (p.startsWith("/api/media/progress/") && req.method === "DELETE") {
        const mediaId = decodeURIComponent(p.slice("/api/media/progress/".length));
        const deleted = progressStore.clearProgress(mediaId);
        broadcastUiEvent("progress", { recentProgress: progressStore.listRecent({ limit: 12 }) });
        return sendJson(res, 200, { ok: true, deleted, mediaId });
      }

      if (p === "/api/media/switch-target" && req.method === "POST") {
        const body = await readJsonBody(req);
        const targetId = String(body.targetId || "").trim();
        if (!targetId) return sendJson(res, 400, { error: "Missing targetId" });
        const out = await coordinator.switchTarget(body.sessionId || null, targetId);
        return sendJson(res, 200, out);
      }

      if (p === "/api/state" && req.method === "GET") {
        const forceRefresh = u.searchParams.get("refresh") === "1";
        let targets = [];
        let targetsError = null;
        const [discInfo] = await Promise.all([
          disc.inspectDisc(forceRefresh, { waitDetails: false }),
          targetRegistry
            .getTargets({ forceRefresh })
            .then((list) => {
              targets = list;
            })
            .catch((err) => {
              targetsError = err.message;
            }),
        ]);
        const stream = disc.readStreamState();
        const [live, sourcePlayback] = await Promise.all([
          caster.getLivePlaybackStatus(targets),
          stream.running ? disc.getSourceStatus() : Promise.resolve({ available: false }),
        ]);
        const publicTargets = targets.map(({ _node, ...rest }) => rest);
        const files = enrichFilesWithProgress(disc.listRippedFiles());
        return sendJson(res, 200, {
          ok: true,
          lanIp,
          mdnsHost: disc.getMdnsHost(),
          port: PORT,
          streamPort: STREAM_PORT,
          basePath: BASE_PATH,
          mediaRoot: disc.MEDIA_ROOT,
          disc: discInfo,
          mediaIdentity: discInfo && discInfo.identity ? discInfo.identity : null,
          resumeCandidate: buildResumeCandidate(discInfo),
          stream,
          sourcePlayback,
          activeCast: live.activeCast,
          playback: live.playback,
          sessions: coordinator.getSessions(),
          recentProgress: progressStore.listRecent({ limit: 12 }),
          mqtt: bus ? bus.getSnapshot() : { connected: false, disabled: true },
          targets: publicTargets,
          targetsError,
          ripJob: disc.getRipJob(),
          files,
        });
      }

      if (p === "/api/cast" && req.method === "POST") {
        const body = await readJsonBody(req);
        const targetId = String(body.targetId || "").trim();
        if (!targetId) return sendJson(res, 400, { error: "Missing targetId" });

        let built;
        if (body.source === "file" && body.fileRel) {
          built = { media: discProvider.buildFileMediaItem(body.fileRel) };
        } else {
          built = await discProvider.buildDiscMediaItem({
            title: body.title,
            audioLang: body.audioLang || "en",
            bitrate: body.bitrate,
          });
        }

        const resumeOpt = typeof body.resume === "number"
          ? "auto"
          : body.resume !== undefined
            ? body.resume
            : "auto";
        const explicitStart = typeof body.startAtSec === "number"
          ? body.startAtSec
          : typeof body.resume === "number"
            ? body.resume
            : null;

        const out = await coordinator.play({
          media: built.media,
          targetId,
          resume: resumeOpt,
          startAtSec: explicitStart,
          options: {
            source: body.source || "disc",
            fileRel: body.fileRel,
            title: body.title,
            audioLang: body.audioLang || "en",
            transcode: body.transcode,
            bitrate: body.bitrate,
            restart: Boolean(body.restart) || body.resume === "restart",
          },
        });

        return sendJson(res, 200, {
          ok: true,
          streamUrl: out.streamUrl,
          reusedStream: out.reusedStream,
          activeCast: caster.getActiveCast(),
          session: out.session,
          stream: disc.readStreamState(),
        });
      }

      if (p === "/api/control" && req.method === "POST") {
        const body = await readJsonBody(req);
        const action = String(body.action || "").trim();
        if (!action) return sendJson(res, 400, { error: "Missing action" });

        if (action === "restart-disc") {
          const curSess = coordinator.getActiveSession();
          const targetId = body.targetId || (curSess && curSess.targetId);
          if (targetId) {
            const built = await discProvider.buildDiscMediaItem({
              title: body.title || (curSess && curSess.media && curSess.media.trackNumber),
              audioLang: body.audioLang || "en",
              bitrate: body.bitrate,
            });
            const out = await coordinator.play({
              media: built.media,
              targetId,
              resume: "restart",
              options: {
                source: "disc",
                title: built.media.trackNumber,
                audioLang: body.audioLang || "en",
                bitrate: body.bitrate,
                restart: true,
              },
            });
            return sendJson(res, 200, { ok: true, action, stream: out.stream, session: out.session });
          }
          const discInfo = await disc.inspectDisc(false, { waitDetails: true });
          if (!discInfo.present) return sendJson(res, 400, { error: "No disc inserted" });
          const prevStream = disc.readStreamState();
          const sr = await disc.startLiveStream({
            kind: discInfo.kind,
            title: body.title || prevStream.title || discInfo.selectedTitle || 1,
            audioLang: body.audioLang || prevStream.audioLang || "en",
            transcode: prevStream.running ? prevStream.transcode : true,
            bitrate: body.bitrate || prevStream.bitrate,
            port: STREAM_PORT,
            restart: true,
            waitForHls: discInfo.kind === "dvd",
          });
          return sendJson(res, 200, { ok: true, action, stream: sr.stream });
        }

        if (action === "quality") {
          await coordinator.refreshSessionPosition().catch(() => {});
          const prevStream = disc.readStreamState();
          const prevSrc = prevStream.running ? await disc.getSourceStatus() : { available: false };
          const curSess = coordinator.getActiveSession();
          const savedTime =
            prevSrc.available && typeof prevSrc.time === "number"
              ? prevSrc.time
              : curSess && typeof curSess.positionSec === "number"
                ? curSess.positionSec
                : 0;
          const targetId = body.targetId || (curSess && curSess.targetId) || null;
          if (targetId) {
            const built = await discProvider.buildDiscMediaItem({
              title: prevStream.title || (curSess && curSess.media && curSess.media.trackNumber),
              audioLang: prevStream.audioLang || "en",
              bitrate: body.bitrate,
            });
            const out = await coordinator.play({
              media: built.media,
              targetId,
              startAtSec: savedTime,
              options: {
                source: "disc",
                title: built.media.trackNumber,
                audioLang: prevStream.audioLang || "en",
                bitrate: body.bitrate,
                restart: true,
              },
            });
            return sendJson(res, 200, {
              ok: true,
              action,
              stream: disc.readStreamState(),
              session: out.session,
              source: await disc.getSourceStatus(),
            });
          }
          const discInfo = await disc.inspectDisc(false, { waitDetails: true });
          if (!discInfo.present) return sendJson(res, 400, { error: "No disc inserted" });
          await disc.startLiveStream({
            kind: discInfo.kind,
            title: prevStream.title || discInfo.selectedTitle || 1,
            audioLang: prevStream.audioLang || "en",
            transcode: true,
            bitrate: body.bitrate,
            port: STREAM_PORT,
            restart: true,
            waitForHls: discInfo.kind === "dvd",
            startTimeSec: savedTime,
          });
          drivers.browser.broadcastPlayerCommand({ type: "seek-sync", streamUrl: `${BASE_PATH}/hls/stream.m3u8` });
          return sendJson(res, 200, {
            ok: true,
            action,
            stream: disc.readStreamState(),
            source: await disc.getSourceStatus(),
          });
        }

        const r = await coordinator.control(body.sessionId || body.targetId || null, action, body);
        return sendJson(res, 200, r);
      }

      if (p === "/api/stream/start" && req.method === "POST") {
        const body = await readJsonBody(req);
        const r = await disc.startLiveStream({
          kind: body.kind || null,
          title: body.title || null,
          audioLang: body.audioLang || "en",
          transcode: body.transcode !== false,
          bitrate: body.bitrate,
          port: STREAM_PORT,
          restart: Boolean(body.restart),
          waitForHls: Boolean(body.waitForHls),
          startTimeSec: typeof body.startAtSec === "number" ? body.startAtSec : 0,
        });
        return sendJson(res, 200, r);
      }

      if (p === "/api/stream/stop" && req.method === "POST") {
        const r = await coordinator.stopSession({ stopSource: true });
        return sendJson(res, 200, { ok: true, stream: r.stream || disc.readStreamState() });
      }

      if (p === "/api/rip/cd" && req.method === "POST") {
        const body = await readJsonBody(req);
        const fmt = body.format === "mp3" || body.format === "wav" ? body.format : "flac";
        const args = ["rip-cd", "--format", fmt];
        if (body.name) args.push("--name", String(body.name));
        const r = disc.startRipJob("rip-cd", args);
        return sendJson(res, r.ok ? 202 : 409, r);
      }

      if (p === "/api/rip/dvd" && req.method === "POST") {
        const body = await readJsonBody(req);
        const args = ["rip-dvd"];
        if (body.mirror) args.push("--mirror");
        if (body.name) args.push("--name", String(body.name));
        const r = disc.startRipJob("rip-dvd", args);
        return sendJson(res, r.ok ? 202 : 409, r);
      }

      if (p === "/api/eject" && req.method === "POST") {
        await coordinator.stopSession({ stopSource: true, actor: "user" }).catch(() => {});
        caster.clearActiveCast();
        const r = await disc.ejectDisc();
        if (r.ok && bus) {
          bus.emitEvent("media", "disc_ejected", {
            actor: "user",
            summary: "Ejected optical disc from SuperDrive",
          });
        }
        return sendJson(res, r.ok ? 200 : 500, r);
      }

      if (p === "/live.m3u" && req.method === "GET") {
        let st = disc.readStreamState();
        if (!st.running) {
          const discInfo = await disc.inspectDisc(false, { waitDetails: true });
          if (!discInfo.present) {
            res.writeHead(404, { "Content-Type": "text/plain" });
            return res.end("No disc inserted\n");
          }
          const started = await disc.startLiveStream({
            kind: discInfo.kind,
            title: discInfo.selectedTitle || 1,
            transcode: discInfo.kind === "dvd",
            port: STREAM_PORT,
          });
          st = started.stream;
        }
        const m3u = `#EXTM3U\n#EXTINF:-1,MacBook SuperDrive Live\n${st.url}\n`;
        res.writeHead(200, {
          "Content-Type": "audio/x-mpegurl; charset=utf-8",
          "Content-Disposition": 'inline; filename="disc-live.m3u"',
          "Cache-Control": "no-store",
        });
        return res.end(m3u);
      }

      if (p === "/playlist.m3u" && req.method === "GET") {
        const files = disc.listRippedFiles().filter((f) => f.isPlayable);
        const lines = ["#EXTM3U"];
        for (const f of files) {
          lines.push(`#EXTINF:-1,${f.rel}`);
          lines.push(`${appBaseUrl}/media/${f.rel.split("/").map(encodeURIComponent).join("/")}`);
        }
        res.writeHead(200, { "Content-Type": "audio/x-mpegurl; charset=utf-8", "Cache-Control": "no-store" });
        return res.end(lines.join("\n") + "\n");
      }

      if (p.startsWith("/media/") && (req.method === "GET" || req.method === "HEAD")) {
        return serveMediaFile(req, res, p.slice("/media/".length));
      }

      if ((req.method === "GET" || req.method === "HEAD") && !p.startsWith("/api/")) {
        return appKit.serveStaticFile(PUBLIC_DIR, p, res, { req, cacheControl: "no-cache" });
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message });
    }
  });
  server.keepAliveTimeout = 30000;
  server.headersTimeout = 35000;
  server.on("close", () => {
    if (discWatcherTimer) {
      clearInterval(discWatcherTimer);
      discWatcherTimer = null;
    }
    for (const c of sseClients) {
      try {
        c.end();
      } catch {}
    }
    sseClients.clear();
    coordinator.shutdown({ clearSession: true }).catch(() => {});
    progressStore.close();
    if (bus && !opts.bus) bus.stop();
  });

  server._mediaCore = { bus, progressStore, targetRegistry, drivers, coordinator };
  return server;
}

if (require.main === module) {
  const server = createAppServer();
  const shutdownGraceful = async () => {
    try {
      await server._mediaCore.coordinator.shutdown({ clearSession: true });
      server._mediaCore.progressStore.close();
      if (server._mediaCore.bus) server._mediaCore.bus.stop();
    } catch {}
    process.exit(0);
  };
  process.on("SIGINT", shutdownGraceful);
  process.on("SIGTERM", shutdownGraceful);

  server.listen(PORT, "0.0.0.0", () => {
    console.log(`disc-caster listening on 0.0.0.0:${PORT} (basePath=${BASE_PATH || "/"})`);
    disc.inspectDisc(false).catch(() => {});
  });
}

module.exports = { createAppServer };
