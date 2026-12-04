"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const { spawn, execFile } = require("child_process");

const HOME = process.env.HOME || os.homedir();
const MEDIA_ROOT = path.resolve(process.env.MEDIA_ROOT || path.join(HOME, "MediaRips"));
const MEDIA_PORT = parseInt(process.env.PORT || process.env.MEDIA_PORT || "8095", 10) || 8095;
const STREAM_PORT = parseInt(process.env.STREAM_PORT || "8096", 10) || 8096;
const STREAM_CONTROL_PORT = parseInt(process.env.STREAM_CONTROL_PORT || "8097", 10) || 8097;
const RAW_BASE = String(process.env.BASE_PATH || "/disc-caster").trim();
const BASE_PATH = !RAW_BASE || RAW_BASE === "/" ? "" : "/" + RAW_BASE.replace(/^\/+|\/+$/g, "");
const MAC_MEDIA_BIN = path.join(HOME, ".local", "bin", "mac-media");
const STATE_FILE = path.join(HOME, ".cluster", "media-stream.state");
const PID_FILE = path.join(HOME, ".cluster", "media-stream.pid");
const PLAYER_PID_FILE = path.join(HOME, ".cluster", "media-player.pid");
const HLS_DIR = path.join(HOME, ".cluster", "hls");

const CHILD_ENV = {
  ...process.env,
  HOME,
  MEDIA_ROOT,
  MEDIA_PORT: String(MEDIA_PORT),
  STREAM_PORT: String(STREAM_PORT),
  PATH: `${path.join(HOME, ".local", "bin")}:/opt/local/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
  DYLD_FALLBACK_LIBRARY_PATH: "/opt/local/lib",
};

const VIRTUAL_IFACE_RE =
  /^(?:lo\d*|tun\d*|utun\d*|tap\d*|docker\d*|br-|bridge\d*|veth|virbr|cni|flannel|kube|podman|lxdbr|incusbr|tailscale|awdl\d*|llw\d*|gif\d*|stf\d*|dummy)/i;

const CACHE_RETRY_MS = 15000;
let cachedDiscKey = null;
let cachedDiscInfo = null;
let lastIncompleteAt = 0;
let inspectBaseInFlight = null;
let detailsProbeInFlight = null;
let detailsProbeKey = null;

function resolveBin(name) {
  const candidates = [
    path.join(HOME, ".local", "bin", name),
    path.join("/opt/local/bin", name),
    path.join("/usr/local/bin", name),
    path.join("/usr/bin", name),
    path.join("/usr/sbin", name),
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {}
  }
  return name;
}

const activeJob = {
  running: false,
  action: null,
  startedAt: null,
  finishedAt: null,
  exitCode: null,
  log: "",
};

function appendJobLog(chunk) {
  activeJob.log += String(chunk || "");
  if (activeJob.log.length > 32768) {
    activeJob.log = activeJob.log.slice(-24576);
  }
}

function getLanIp() {
  const ifaces = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (VIRTUAL_IFACE_RE.test(name)) continue;
    for (const a of addrs || []) {
      if (a && !a.internal && a.family === "IPv4") {
        return a.address;
      }
    }
  }
  return "127.0.0.1";
}

function getMdnsHost() {
  const raw = os.hostname();
  return raw.endsWith(".local") ? raw : `${raw}.local`;
}

function runBin(bin, args, timeoutMs = 8000) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, env: CHILD_ENV, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        exitCode: err && typeof err.code === "number" ? err.code : err ? 1 : 0,
        stdout: String(stdout || ""),
        stderr: String(stderr || ""),
      });
    });
  });
}

function parseDrutilStatus(raw) {
  const txt = String(raw || "");
  const lines = txt.split(/\r?\n/);
  let vendorProduct = null;
  for (let i = 0; i < lines.length; i += 1) {
    if (/Vendor\s+Product\s+Rev/i.test(lines[i]) && lines[i + 1]) {
      vendorProduct = lines[i + 1].trim().replace(/\s+/g, " ");
      break;
    }
  }
  if (/No Media Inserted/i.test(txt)) {
    return {
      present: false,
      type: null,
      device: null,
      rawDevice: null,
      spaceUsedText: null,
      vendorProduct,
      raw: txt.trim(),
    };
  }
  const typeMatch = txt.match(/Type:\s*([^\r\n]+?)(?:\s+Name:|\s*$)/im);
  const nameMatch = txt.match(/Name:\s*(\/dev\/\S+)/i);
  const usedMatch = txt.match(/Space Used:\s*([^\r\n]+)/i);
  const device = nameMatch ? nameMatch[1].trim() : null;
  const rawDevice = device && device.startsWith("/dev/disk") ? `/dev/rdisk${device.slice("/dev/disk".length)}` : device;
  const type = typeMatch ? typeMatch[1].trim() : null;
  return {
    present: Boolean(device || (type && !/No Media/i.test(type))),
    type,
    device,
    rawDevice,
    spaceUsedText: usedMatch ? usedMatch[1].trim().replace(/\s+/g, " ") : null,
    vendorProduct,
    raw: txt.trim(),
  };
}

function parseLsdvdOutput(raw) {
  const txt = String(raw || "");
  const discTitleMatch = txt.match(/^Disc Title:\s*(.+)$/m);
  const longestMatch = txt.match(/^Longest track:\s*(\d+)/m);
  const titles = [];
  let current = null;

  for (const line of txt.split(/\r?\n/)) {
    const tm = line.match(/^Title:\s*(\d+),\s*Length:\s*([0-9:.]+)\s+Chapters:\s*(\d+),\s*Cells:\s*(\d+)/);
    if (tm) {
      current = {
        number: parseInt(tm[1], 10),
        length: tm[2],
        chapters: parseInt(tm[3], 10),
        cells: parseInt(tm[4], 10),
        audio: [],
      };
      titles.push(current);
      continue;
    }
    const am = line.match(/^\s*Audio:\s*(\d+),\s*Language:\s*([a-z]{2,3})\s*-\s*([^,]+),\s*Format:\s*([^,]+),\s*Frequency:\s*\d+,\s*Quantization:\s*[^,]+,\s*Channels:\s*(\d+)/i);
    if (am && current) {
      current.audio.push({
        index: parseInt(am[1], 10),
        lang: am[2].toLowerCase(),
        langName: am[3].trim(),
        format: am[4].trim().toLowerCase(),
        channels: parseInt(am[5], 10),
      });
    }
  }

  const longestTrack = longestMatch
    ? parseInt(longestMatch[1], 10)
    : titles.reduce((best, t) => (!best || t.length > best.length ? t : best), null)?.number || 1;

  return {
    discTitle: discTitleMatch ? discTitleMatch[1].trim() : null,
    longestTrack,
    titles,
  };
}

function parseCdparanoiaOutput(raw) {
  const txt = String(raw || "");
  const tracks = [];
  for (const line of txt.split(/\r?\n/)) {
    const m = line.match(/^\s*(\d+)\.\s+\d+\s+\[([0-9:.]+)\]/);
    if (m) {
      tracks.push({
        number: parseInt(m[1], 10),
        length: m[2],
      });
    }
  }
  const totalMatch = txt.match(/^TOTAL\s+\d+\s+\[([0-9:.]+)\]/m);
  return {
    tracks,
    totalLength: totalMatch ? totalMatch[1] : null,
  };
}

function formatDiscLabel(rawName) {
  const s = String(rawName || "").trim();
  if (!s || /^unknown$/i.test(s)) return null;
  return s
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

function parseLengthToSec(lenStr) {
  const m = String(lenStr || "").trim().match(/^(\d+):(\d{1,2}):(\d{1,2})(?:\.(\d+))?$/);
  if (!m) {
    const mm = String(lenStr || "").trim().match(/^(\d+):(\d{1,2})(?:\.(\d+))?$/);
    if (!mm) return 0;
    return parseInt(mm[1], 10) * 60 + parseInt(mm[2], 10);
  }
  return parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseInt(m[3], 10);
}

function sha1Short(str, len = 8) {
  return crypto.createHash("sha1").update(String(str || ""), "utf8").digest("hex").slice(0, len);
}

function computeDiscIdentity(discInfo) {
  if (!discInfo || !discInfo.present) return null;
  const kind = discInfo.kind === "cd" ? "cd" : "dvd";
  if (kind === "dvd") {
    const rawSlug = (discInfo.volumeName || discInfo.label || "dvd")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "dvd";
    const titlesSig = Array.isArray(discInfo.titles) && discInfo.titles.length
      ? discInfo.titles.map((t) => `${t.number}:${t.length}`).join(",")
      : "";
    const sig = `${discInfo.spaceUsedText || ""}|${titlesSig}`;
    const hash = sha1Short(sig || rawSlug, 8);
    const containerId = `dvd:${rawSlug}:${hash}`;
    const selTitle = discInfo.selectedTitle || 1;
    const titleObj = Array.isArray(discInfo.titles) ? discInfo.titles.find((t) => Number(t.number) === Number(selTitle)) : null;
    return {
      kind: "dvd",
      containerId,
      mediaId: `${containerId}:t${selTitle}`,
      fingerprint: hash,
      label: discInfo.label || "Inserted DVD",
      durationSec: titleObj ? parseLengthToSec(titleObj.length) : 0,
    };
  }

  const tracksSig = Array.isArray(discInfo.tracks) && discInfo.tracks.length
    ? discInfo.tracks.map((t) => `${t.number}:${t.length}`).join(",")
    : (discInfo.spaceUsedText || discInfo.label || "cd");
  const hash = sha1Short(tracksSig, 10);
  const containerId = `cd:${hash}`;
  const totalDur = Array.isArray(discInfo.tracks)
    ? discInfo.tracks.reduce((acc, tr) => acc + parseLengthToSec(tr.length), 0)
    : 0;
  return {
    kind: "cd",
    containerId,
    mediaId: containerId,
    fingerprint: hash,
    label: discInfo.label || "Audio CD",
    durationSec: totalDur,
  };
}

function computeTitleMediaId(discInfo, titleNum) {
  const id = computeDiscIdentity(discInfo);
  if (!id) return null;
  if (id.kind === "cd") return id.mediaId;
  return `${id.containerId}:t${titleNum || discInfo.selectedTitle || 1}`;
}

function computeFileIdentity(fileRel) {
  const cleanRel = String(fileRel || "").replace(/^\/+/, "");
  const dir = path.posix.dirname(cleanRel);
  return {
    mediaId: `file:${cleanRel}`,
    containerId: dir && dir !== "." ? `dir:${dir}` : "dir:root",
  };
}

async function getDiskutilVolume(device) {
  if (!device) return { volumeName: null, mountPoint: null };
  const r = await runBin(resolveBin("diskutil"), ["info", device], 5000);
  if (!r.ok && !r.stdout) return { volumeName: null, mountPoint: null };
  const volM = r.stdout.match(/Volume Name:\s*(.+)$/m);
  const mntM = r.stdout.match(/Mount Point:\s*(.+)$/m);
  const volumeName = volM ? volM[1].trim() : null;
  const mountPoint = mntM ? mntM[1].trim() : null;
  return {
    volumeName: volumeName && !/Not applicable/i.test(volumeName) ? volumeName : null,
    mountPoint: mountPoint && !/Not applicable/i.test(mountPoint) ? mountPoint : null,
  };
}

function startOpticalDetailsProbe(cacheKey, kind, rawDevice, device) {
  if (detailsProbeInFlight && detailsProbeKey === cacheKey) return detailsProbeInFlight;
  detailsProbeKey = cacheKey;
  const runDetails = async () => {
    try {
      if (kind === "dvd") {
        const targetDev = rawDevice || device;
        const lsd = await runBin(resolveBin("lsdvd"), ["-a", targetDev], 45000);
        const parsed = parseLsdvdOutput(lsd.stdout + "\n" + lsd.stderr);
        const titles = parsed.titles || [];
        if (cachedDiscKey !== cacheKey || !cachedDiscInfo) return cachedDiscInfo;
        const probeComplete = titles.length > 0 && (lsd.ok || Boolean(parsed.longestTrack));
        if (!probeComplete) {
          lastIncompleteAt = Date.now();
          cachedDiscInfo = {
            ...cachedDiscInfo,
            probeComplete: cachedDiscInfo.titles && cachedDiscInfo.titles.length > 0,
            probingDetails: false,
            probedAt: new Date().toISOString(),
          };
          return cachedDiscInfo;
        }
        lastIncompleteAt = 0;
        const selectedTitle = parsed.longestTrack || (titles[0] ? titles[0].number : 1);
        const mainObj = titles.find((t) => t.number === selectedTitle) || titles[0];
        const audioLanguages = [];
        if (mainObj && mainObj.audio.length) {
          const seen = new Set();
          for (const a of mainObj.audio) {
            if (!seen.has(a.lang)) {
              seen.add(a.lang);
              audioLanguages.push({ code: a.lang, name: a.langName });
            }
          }
        }
        let label = cachedDiscInfo.label;
        let volumeName = cachedDiscInfo.volumeName;
        if (!volumeName && parsed.discTitle && !/^unknown$/i.test(parsed.discTitle)) {
          volumeName = parsed.discTitle;
          label = formatDiscLabel(volumeName) || label;
        }
        cachedDiscInfo = {
          ...cachedDiscInfo,
          probeComplete: true,
          probingDetails: false,
          label,
          volumeName,
          selectedTitle,
          titles,
          audioLanguages: audioLanguages.length ? audioLanguages : cachedDiscInfo.audioLanguages,
          probedAt: new Date().toISOString(),
        };
        cachedDiscInfo.identity = computeDiscIdentity(cachedDiscInfo);
        return cachedDiscInfo;
      }

      const cdp = await runBin(resolveBin("cdparanoia"), ["-Q", "-d", device], 20000);
      const parsedCd = parseCdparanoiaOutput(cdp.stdout + "\n" + cdp.stderr);
      const tracks = parsedCd.tracks || [];
      if (cachedDiscKey !== cacheKey || !cachedDiscInfo) return cachedDiscInfo;
      const probeComplete = tracks.length > 0 || cdp.ok;
      lastIncompleteAt = probeComplete ? 0 : Date.now();
      cachedDiscInfo = {
        ...cachedDiscInfo,
        probeComplete,
        probingDetails: false,
        tracks: tracks.length ? tracks : cachedDiscInfo.tracks,
        probedAt: new Date().toISOString(),
      };
      cachedDiscInfo.identity = computeDiscIdentity(cachedDiscInfo);
      return cachedDiscInfo;
    } catch {
      if (cachedDiscKey === cacheKey && cachedDiscInfo) {
        cachedDiscInfo = { ...cachedDiscInfo, probingDetails: false };
      }
      return cachedDiscInfo;
    } finally {
      detailsProbeInFlight = null;
      detailsProbeKey = null;
    }
  };
  detailsProbeInFlight = runDetails();
  return detailsProbeInFlight;
}

async function inspectDisc(force = false, { waitDetails = false } = {}) {
  if (!inspectBaseInFlight) {
    inspectBaseInFlight = (async () => {
      const dr = await runBin(resolveBin("drutil"), ["status"], 5000);
      const base = parseDrutilStatus(dr.stdout || dr.stderr);
      if (!base.present || !base.device) {
        cachedDiscKey = null;
        cachedDiscInfo = {
          present: false,
          kind: null,
          probeComplete: true,
          probingDetails: false,
          label: null,
          volumeName: null,
          mountPoint: null,
          type: null,
          device: null,
          rawDevice: null,
          spaceUsedText: null,
          vendorProduct: base.vendorProduct,
          selectedTitle: null,
          titles: [],
          tracks: [],
          audioLanguages: [],
          probedAt: new Date().toISOString(),
        };
        return cachedDiscInfo;
      }

      const vol = await getDiskutilVolume(base.device);
      const cacheKey = `${base.device}:${base.spaceUsedText || ""}:${vol.volumeName || ""}`;
      const isDvd = /DVD/i.test(base.type || "") || (vol.mountPoint && fs.existsSync(path.join(vol.mountPoint, "VIDEO_TS")));
      const kind = isDvd ? "dvd" : "cd";
      const keyChanged = cachedDiscKey !== cacheKey || !cachedDiscInfo;

      if (keyChanged) {
        lastIncompleteAt = 0;
        cachedDiscKey = cacheKey;
        cachedDiscInfo = {
          present: true,
          kind,
          probeComplete: false,
          probingDetails: true,
          label: formatDiscLabel(vol.volumeName) || (kind === "dvd" ? "Inserted DVD" : "Audio CD"),
          volumeName: vol.volumeName,
          mountPoint: vol.mountPoint,
          type: base.type,
          device: base.device,
          rawDevice: base.rawDevice,
          spaceUsedText: base.spaceUsedText,
          vendorProduct: base.vendorProduct,
          selectedTitle: kind === "dvd" ? 1 : null,
          titles: [],
          tracks: [],
          audioLanguages: [{ code: "en", name: "English" }],
          probedAt: new Date().toISOString(),
        };
        cachedDiscInfo.identity = computeDiscIdentity(cachedDiscInfo);
        startOpticalDetailsProbe(cacheKey, kind, base.rawDevice, base.device);
      } else {
        const needsDetails = cachedDiscInfo.probeComplete === false && Date.now() - lastIncompleteAt >= CACHE_RETRY_MS;
        if (force || (needsDetails && !detailsProbeInFlight)) {
          cachedDiscInfo = { ...cachedDiscInfo, probingDetails: true };
          startOpticalDetailsProbe(cacheKey, kind, base.rawDevice, base.device);
        }
      }
      return cachedDiscInfo;
    })().finally(() => {
      inspectBaseInFlight = null;
    });
  }

  const info = await inspectBaseInFlight;
  if (waitDetails && info && info.present && detailsProbeInFlight) {
    await Promise.race([
      detailsProbeInFlight.catch(() => null),
      new Promise((resolve) => setTimeout(resolve, 35000)),
    ]);
    return cachedDiscInfo ? { ...cachedDiscInfo, probingDetails: Boolean(detailsProbeInFlight) } : info;
  }
  return info ? { ...info, probingDetails: Boolean(detailsProbeInFlight) } : info;
}

function readStreamState() {
  let pid = null;
  try {
    const rawPid = fs.readFileSync(PID_FILE, "utf8").trim();
    if (/^\d+$/.test(rawPid)) {
      const p = parseInt(rawPid, 10);
      process.kill(p, 0);
      pid = p;
    }
  } catch {
    pid = null;
  }
  if (!pid) return { running: false };

  const info = { running: true, pid };
  try {
    const raw = fs.readFileSync(STATE_FILE, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const eq = line.indexOf("=");
      if (eq > 0) info[line.slice(0, eq).trim().toLowerCase()] = line.slice(eq + 1).trim();
    }
  } catch {}

  const port = parseInt(info.port || String(STREAM_PORT), 10) || STREAM_PORT;
  const controlPort = parseInt(info.control_port || String(STREAM_CONTROL_PORT), 10) || STREAM_CONTROL_PORT;
  const bitrate = parseInt(info.bitrate || "2200", 10) || 2200;
  const ext = info.type === "cd" ? "mp3" : "ts";
  const lanIp = getLanIp();
  const mdnsHost = getMdnsHost();
  const hasHls = info.type !== "cd" && info.transcode === "1";
  const hlsPlaylist = path.join(HLS_DIR, "stream.m3u8");
  let hlsReady = false;
  if (hasHls) {
    try {
      const m3u8 = fs.readFileSync(hlsPlaylist, "utf8");
      hlsReady = filterValidHlsPlaylist(m3u8, HLS_DIR).validCount >= 1;
    } catch {}
  }
  return {
    running: true,
    pid,
    type: info.type || "dvd",
    device: info.device || null,
    title: info.title ? parseInt(info.title, 10) || info.title : null,
    audioLang: info.audio_lang || "en",
    transcode: info.transcode === "1",
    bitrate,
    port,
    controlPort,
    started: info.started || null,
    url: `http://${lanIp}:${port}/stream.${ext}`,
    mdnsUrl: `http://${mdnsHost}:${port}/stream.${ext}`,
    hlsReady,
    hlsUrl: hasHls ? `http://${lanIp}:${MEDIA_PORT}${BASE_PATH}/hls/stream.m3u8` : null,
    hlsRelativeUrl: hasHls ? `${BASE_PATH}/hls/stream.m3u8` : null,
  };
}

function filterValidHlsPlaylist(rawM3u8, hlsDir = HLS_DIR) {
  const lines = String(rawM3u8 || "").split(/\r?\n/);
  const headers = [];
  const entries = [];
  let mediaSeq = 1;
  let pendingInf = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const seqM = line.match(/^#EXT-X-MEDIA-SEQUENCE:(\d+)/i);
    if (seqM) {
      mediaSeq = parseInt(seqM[1], 10);
      continue;
    }
    if (line.startsWith("#EXTINF:")) {
      pendingInf = line;
      continue;
    }
    if (line.startsWith("#")) {
      headers.push(line);
      continue;
    }
    if (pendingInf) {
      const durM = pendingInf.match(/^#EXTINF:([0-9.]+)/i);
      const dur = durM ? parseFloat(durM[1]) : 0;
      const segName = path.basename(line);
      let size = 0;
      try {
        size = fs.statSync(path.join(hlsDir, segName)).size;
      } catch {}
      entries.push({ inf: pendingInf, uri: line, dur, size });
      pendingInf = null;
    }
  }

  let droppedLeading = 0;
  let seenValid = false;
  const kept = [];
  let droppedTotal = 0;

  for (const e of entries) {
    const isStub = e.dur < 0.25 || e.size < 8192;
    if (isStub) {
      droppedTotal += 1;
      if (!seenValid) droppedLeading += 1;
      continue;
    }
    seenValid = true;
    kept.push(e);
  }

  const maxDur = kept.reduce((m, k) => Math.max(m, k.dur || 0), 0);
  const targetDuration = Math.max(1, Math.ceil(maxDur || 4));
  const mediaSequence = mediaSeq + droppedLeading;

  const baseHeaders = (headers.length
    ? headers
    : ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-ALLOW-CACHE:NO"]
  ).filter((h) => !/^#EXT-X-TARGETDURATION:/i.test(h));
  const outHeaders = [];
  let insertedTarget = false;
  for (const h of baseHeaders) {
    outHeaders.push(h);
    if (!insertedTarget && /^#EXTM3U$/i.test(h)) {
      outHeaders.push(`#EXT-X-TARGETDURATION:${targetDuration}`);
      insertedTarget = true;
    }
  }
  if (!insertedTarget) {
    outHeaders.unshift("#EXTM3U", `#EXT-X-TARGETDURATION:${targetDuration}`);
  }

  const outLines = [...outHeaders, `#EXT-X-MEDIA-SEQUENCE:${mediaSequence}`];
  for (const k of kept) {
    outLines.push(k.inf);
    outLines.push(k.uri);
  }
  return {
    text: outLines.join("\n") + "\n",
    validCount: kept.length,
    droppedCount: droppedTotal,
    targetDuration,
    mediaSequence,
    segments: kept,
  };
}

function waitForHlsPlaylist(timeoutMs = 24000) {
  return new Promise((resolve) => {
    const startMs = Date.now();
    const deadline = startMs + timeoutMs;
    const m3u8Path = path.join(HLS_DIR, "stream.m3u8");
    const check = () => {
      try {
        const txt = fs.readFileSync(m3u8Path, "utf8");
        const count = filterValidHlsPlaylist(txt, HLS_DIR).validCount;
        if (count >= 6) return resolve(true);
        if (count >= 4 && Date.now() - startMs >= 12000) return resolve(true);
        if (count >= 1 && Date.now() - startMs >= 18000) return resolve(true);
      } catch {}
      if (Date.now() >= deadline) return resolve(false);
      setTimeout(check, 350);
    };
    check();
  });
}

function probeLocalStreamBytes(port, ext, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const attempt = () => {
      let settled = false;
      const req = http.get(
        {
          hostname: "127.0.0.1",
          port,
          path: `/stream.${ext}`,
          timeout: 3000,
        },
        (res) => {
          let bytes = 0;
          let firstByte = null;
          res.on("data", (chunk) => {
            if (firstByte === null && chunk.length) firstByte = chunk[0];
            bytes += chunk.length;
            if (bytes >= 32768 && !settled) {
              settled = true;
              req.destroy();
              resolve({ ok: true, bytes, firstByte });
            }
          });
          res.on("end", () => {
            if (settled) return;
            settled = true;
            if (bytes > 0) resolve({ ok: true, bytes, firstByte });
            else retry();
          });
          res.on("error", () => {
            if (settled) return;
            settled = true;
            retry();
          });
        }
      );
      req.on("error", () => {
        if (settled) return;
        settled = true;
        retry();
      });
      req.on("timeout", () => {
        req.destroy();
      });
    };

    const retry = () => {
      if (Date.now() >= deadline) return resolve({ ok: false, bytes: 0 });
      setTimeout(attempt, 400);
    };

    attempt();
  });
}

async function startLiveStream({
  kind = null,
  title = null,
  audioLang = "en",
  transcode = true,
  bitrate = null,
  port = STREAM_PORT,
  restart = false,
  waitForHls = false,
  startTimeSec = 0,
} = {}) {
  const disc = await inspectDisc(false, { waitDetails: !title });
  if (!disc.present) {
    throw new Error("No disc inserted in the MacBook Pro SuperDrive.");
  }

  const resolvedKind = kind || disc.kind || "dvd";
  const resolvedTitle = resolvedKind === "dvd" ? (title ? parseInt(title, 10) : disc.selectedTitle || 1) : null;
  const resolvedLang = String(audioLang || "en").replace(/[^a-zA-Z-]/g, "") || "en";
  const useTranscode = resolvedKind === "dvd" ? Boolean(transcode) : false;
  const rawBitrate = bitrate !== null && bitrate !== undefined ? parseInt(bitrate, 10) : null;
  const resolvedBitrate = rawBitrate && !Number.isNaN(rawBitrate) ? Math.max(800, Math.min(6000, rawBitrate)) : 2200;
  const resolvedPort = parseInt(port || STREAM_PORT, 10) || STREAM_PORT;
  const resolvedStartSec = Math.max(0, Math.floor(Number(startTimeSec) || 0));

  const existing = readStreamState();
  const sameBitrate = !rawBitrate || Number(existing.bitrate) === Number(resolvedBitrate);
  if (
    !restart &&
    resolvedStartSec <= 3 &&
    existing.running &&
    existing.type === resolvedKind &&
    existing.port === resolvedPort &&
    (resolvedKind !== "dvd" ||
      (Number(existing.title) === Number(resolvedTitle) &&
        Boolean(existing.transcode) === useTranscode &&
        existing.audioLang === resolvedLang &&
        sameBitrate))
  ) {
    if (waitForHls && useTranscode && resolvedKind === "dvd" && !existing.hlsReady) {
      await waitForHlsPlaylist(24000);
    }
    return { ok: true, reused: true, stream: readStreamState() };
  }

  const args = ["stream-disc", resolvedKind, "--port", String(resolvedPort), "--control-port", String(STREAM_CONTROL_PORT)];
  if (resolvedStartSec > 0) {
    args.push("--start-time", String(resolvedStartSec));
  }
  if (resolvedKind === "dvd") {
    args.push("--title", String(resolvedTitle), "--audio-lang", resolvedLang, "--bitrate", String(resolvedBitrate));
    if (useTranscode) args.push("--transcode");
  }

  const res = await runBin(MAC_MEDIA_BIN, args, 15000);
  if (!res.ok) {
    throw new Error((res.stderr || res.stdout || "Failed to start VLC disc stream").trim());
  }

  const ext = resolvedKind === "cd" ? "mp3" : "ts";
  const probe = await probeLocalStreamBytes(resolvedPort, ext, 10000);
  if (!probe.ok) {
    throw new Error(`VLC started but /stream.${ext} produced no bytes on port ${resolvedPort}`);
  }
  if (resolvedStartSec > 10 && resolvedKind === "dvd") {
    try {
      const src = await getSourceStatus();
      if (src.available && Math.abs((src.time || 0) - resolvedStartSec) > 12) {
        await controlSource("seek", { positionSec: resolvedStartSec });
      }
    } catch {}
  }
  if (waitForHls && useTranscode && resolvedKind === "dvd") {
    const hlsOk = await waitForHlsPlaylist(24000);
    if (!hlsOk) {
      throw new Error("VLC started but HLS playlist did not produce segments in time");
    }
  }

  return {
    ok: true,
    reused: false,
    bytesVerified: probe.bytes,
    stream: readStreamState(),
  };
}

function vlcSourceRequest(query = "", controlPort = STREAM_CONTROL_PORT) {
  return new Promise((resolve, reject) => {
    const reqPath = `/requests/status.json${query ? `?${query}` : ""}`;
    const auth = Buffer.from(":disc", "utf8").toString("base64");
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: controlPort || STREAM_CONTROL_PORT,
        path: reqPath,
        method: "GET",
        headers: { Authorization: `Basic ${auth}` },
        timeout: 2500,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(new Error(`VLC HTTP ${res.statusCode}`));
          }
          try {
            resolve(JSON.parse(text));
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("VLC control request timed out")));
    req.on("error", reject);
    req.end();
  });
}

function formatSourceStatus(d) {
  if (!d || typeof d !== "object") return { available: false };
  const inf = d.information || {};
  const chapters = Array.isArray(inf.chapters)
    ? inf.chapters.length
    : typeof inf.chapters === "number"
      ? inf.chapters
      : null;
  const chapter = inf.chapter !== undefined && inf.chapter !== null ? Number(inf.chapter) : null;
  const title = inf.title !== undefined && inf.title !== null ? Number(inf.title) : null;
  const state = String(d.state || "unknown").toLowerCase();
  return {
    available: true,
    state,
    paused: state === "paused",
    time: Number(d.time || 0),
    length: Number(d.length || 0),
    position: Number(d.position || 0),
    rate: Number(d.rate || 1),
    chapter,
    chapters,
    title,
  };
}

async function getSourceStatus() {
  const st = readStreamState();
  if (!st.running) return { available: false };
  try {
    const data = await vlcSourceRequest("", st.controlPort || STREAM_CONTROL_PORT);
    return formatSourceStatus(data);
  } catch {
    return { available: false };
  }
}

async function controlSource(action, params = {}) {
  const st = readStreamState();
  if (!st.running) throw new Error("No active MacBook disc stream to control");
  const controlPort = st.controlPort || STREAM_CONTROL_PORT;
  const curRaw = await vlcSourceRequest("", controlPort);
  const cur = formatSourceStatus(curRaw);

  let expectedChapter = null;
  let expectedRate = null;

  if (action === "pause") {
    if (params.toggle || !cur.paused) {
      await vlcSourceRequest("command=pl_pause", controlPort);
    }
  } else if (action === "resume" || action === "play") {
    if (cur.paused) {
      await vlcSourceRequest("command=pl_pause", controlPort);
    }
  } else if (action === "toggle") {
    await vlcSourceRequest("command=pl_pause", controlPort);
  } else if (action === "seek") {
    let val;
    if (params.positionSec !== undefined && params.positionSec !== null && params.positionSec !== "") {
      val = String(Math.max(0, Math.floor(Number(params.positionSec) || 0)));
    } else if (params.percent !== undefined && params.percent !== null && params.percent !== "") {
      const pct = Math.max(0, Math.min(100, Number(params.percent) || 0));
      val = `${pct}%25`;
    } else {
      const sec = Math.round(Number(params.seconds || 0));
      val = sec >= 0 ? `%2B${sec}` : `${sec}`;
    }
    await vlcSourceRequest(`command=seek&val=${val}`, controlPort);
  } else if (action === "chapter") {
    const maxChapter = typeof cur.chapters === "number" && cur.chapters > 0 ? cur.chapters - 1 : 999;
    if (params.delta !== undefined && params.delta !== null) {
      const d = parseInt(params.delta, 10) || 0;
      const curCh = typeof cur.chapter === "number" && cur.chapter >= 0 ? cur.chapter : 0;
      expectedChapter = Math.max(0, Math.min(maxChapter, curCh + d));
    } else {
      expectedChapter = Math.max(0, Math.min(maxChapter, parseInt(params.chapter, 10) || 0));
    }
    await vlcSourceRequest(`command=chapter&val=${expectedChapter}`, controlPort);
  } else if (action === "rate") {
    expectedRate = Math.max(0.5, Math.min(4, Number(params.rate) || 1));
    await vlcSourceRequest(`command=rate&val=${expectedRate}`, controlPort);
  } else {
    throw new Error(`Unsupported source control action '${action}'`);
  }

  const deadline = Date.now() + 700;
  await new Promise((resolve) => setTimeout(resolve, 120));
  let nextRaw = await vlcSourceRequest("", controlPort).catch(() => null);
  const isSettled = (raw) => {
    if (!raw) return false;
    const next = formatSourceStatus(raw);
    if (action === "seek") return Math.abs(next.time - cur.time) >= 2;
    if (action === "chapter") return expectedChapter === cur.chapter || next.chapter === expectedChapter || next.chapter !== cur.chapter;
    if (action === "pause") return params.toggle ? next.paused !== cur.paused : next.paused === true;
    if (action === "resume" || action === "play") return next.paused === false;
    if (action === "toggle") return next.paused !== cur.paused;
    if (action === "rate") return Math.abs(next.rate - expectedRate) < 0.05;
    return true;
  };
  while (Date.now() < deadline && !isSettled(nextRaw)) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    nextRaw = await vlcSourceRequest("", controlPort).catch(() => null);
  }
  return {
    ok: true,
    action,
    source: nextRaw ? formatSourceStatus(nextRaw) : await getSourceStatus(),
  };
}

async function stopLiveStream() {
  const res = await runBin(MAC_MEDIA_BIN, ["stop-stream"], 8000);
  return { ok: res.ok, output: (res.stdout || res.stderr).trim(), stream: readStreamState() };
}

async function ejectDisc() {
  const res = await runBin(MAC_MEDIA_BIN, ["eject"], 20000);
  cachedDiscKey = null;
  cachedDiscInfo = null;
  lastIncompleteAt = 0;
  const check = await runBin(resolveBin("drutil"), ["status"], 4000);
  const base = parseDrutilStatus(check.stdout || check.stderr);
  const stillPresent = Boolean(base.present && base.device);
  const ok = Boolean(res.ok && !stillPresent);
  return {
    ok,
    stillPresent,
    output: (res.stdout || res.stderr).trim(),
    error: !ok ? (res.stderr || res.stdout || "Disc could not be ejected from SuperDrive").trim() : null,
  };
}

function startRipJob(action, args) {
  if (activeJob.running) {
    return { ok: false, error: `Job '${activeJob.action}' is already running` };
  }
  activeJob.running = true;
  activeJob.action = action;
  activeJob.startedAt = new Date().toISOString();
  activeJob.finishedAt = null;
  activeJob.exitCode = null;
  activeJob.log = `$ mac-media ${args.join(" ")}\n`;

  const child = spawn(MAC_MEDIA_BIN, args, {
    env: CHILD_ENV,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", appendJobLog);
  child.stderr.on("data", appendJobLog);
  child.on("close", (code) => {
    activeJob.running = false;
    activeJob.exitCode = typeof code === "number" ? code : 1;
    activeJob.finishedAt = new Date().toISOString();
  });
  child.on("error", (err) => {
    appendJobLog(`\nERROR: ${err.message}\n`);
    activeJob.running = false;
    activeJob.exitCode = 1;
    activeJob.finishedAt = new Date().toISOString();
  });
  return { ok: true, started: action };
}

function getRipJob() {
  return { ...activeJob };
}

function listRippedFiles(dir = MEDIA_ROOT, relBase = "") {
  const out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const d of entries) {
    if (d.name.startsWith(".")) continue;
    const full = path.join(dir, d.name);
    const rel = relBase ? `${relBase}/${d.name}` : d.name;
    if (d.isDirectory()) {
      out.push(...listRippedFiles(full, rel));
    } else if (d.isFile()) {
      const ext = path.extname(d.name).toLowerCase();
      if ([".flac", ".mp3", ".wav", ".vob", ".mp4", ".mkv", ".iso", ".m3u"].includes(ext)) {
        let size = 0;
        let mtime = null;
        try {
          const st = fs.statSync(full);
          size = st.size;
          mtime = st.mtime.toISOString();
        } catch {}
        const id = computeFileIdentity(rel);
        out.push({
          rel,
          name: d.name,
          ext,
          size,
          sizeMB: Number((size / 1048576).toFixed(2)),
          mtime,
          isPlayable: ext !== ".m3u" && ext !== ".iso",
          kind: [".flac", ".mp3", ".wav"].includes(ext) ? "audio" : "video",
          mediaId: id.mediaId,
          containerId: id.containerId,
        });
      }
    }
  }
  return out;
}

function getHlsMarker() {
  try {
    const raw = fs.readFileSync(path.join(HLS_DIR, "stream.m3u8"), "utf8");
    const filtered = filterValidHlsPlaylist(raw, HLS_DIR);
    return (filtered.mediaSequence || 0) + (filtered.validCount || 0);
  } catch {
    return 0;
  }
}

module.exports = {
  MEDIA_ROOT,
  MEDIA_PORT,
  STREAM_PORT,
  STREAM_CONTROL_PORT,
  BASE_PATH,
  HLS_DIR,
  PLAYER_PID_FILE,
  resolveBin,
  getLanIp,
  getMdnsHost,
  parseDrutilStatus,
  parseLsdvdOutput,
  parseCdparanoiaOutput,
  formatDiscLabel,
  parseLengthToSec,
  computeDiscIdentity,
  computeTitleMediaId,
  computeFileIdentity,
  inspectDisc,
  readStreamState,
  filterValidHlsPlaylist,
  getHlsMarker,
  waitForHlsPlaylist,
  startLiveStream,
  stopLiveStream,
  getSourceStatus,
  controlSource,
  ejectDisc,
  startRipJob,
  getRipJob,
  listRippedFiles,
};
