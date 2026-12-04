const BASE = String((document.querySelector('meta[name="pc-base-path"]') || {}).content || "").replace(/\/+$/, "");
const USE_BASE = BASE && (location.pathname === BASE || location.pathname.startsWith(BASE + "/"));
const PREFIX = USE_BASE ? BASE : "";

let stateData = null;
let pollInFlight = false;
let pollTimer = null;
let inlineHls = null;
let inlineOpen = false;
let hlsLibLoaded = false;

function apiUrl(p) {
  return PREFIX + "/" + String(p || "").replace(/^\/+/, "");
}

document.getElementById("m3uLink").href = apiUrl("live.m3u");
document.getElementById("fullPlayerLink").href = apiUrl("player");
document.getElementById("playlistLink").href = apiUrl("playlist.m3u");
document.getElementById("sheetM3uLink").href = apiUrl("live.m3u");
document.getElementById("sheetPlayerLink").href = apiUrl("player");
document.getElementById("sheetPlaylistLink").href = apiUrl("playlist.m3u");

function setDcTab(tab) {
  document.body.setAttribute("data-dc-tab", tab);
  document.querySelectorAll("[data-dc-nav]").forEach((b) => {
    b.classList.toggle("active", b.getAttribute("data-dc-nav") === tab);
  });
  closeDcMoreSheet();
}

function openDcMoreSheet() {
  document.getElementById("dcMoreSheet").classList.add("open");
}

function closeDcMoreSheet() {
  document.getElementById("dcMoreSheet").classList.remove("open");
}

function setTargetGroup(grp, btnEl) {
  document.querySelectorAll("#targetGroupBar .seg-btn").forEach((b) => b.classList.remove("active"));
  if (btnEl) btnEl.classList.add("active");
  document.querySelectorAll(".target-group-block").forEach((el) => {
    el.style.display = grp === "all" || el.getAttribute("data-tgroup") === grp ? "block" : "none";
  });
}

function toggleNpExpand() {
  const np = document.getElementById("nowPlaying");
  const btn = document.getElementById("npExpandBtn");
  const exp = np.classList.toggle("np-expanded");
  if (btn) btn.innerHTML = exp ? "&#x2304;" : "&#x2303;";
}

function showToast(msg, kind) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.className = "toast" + (kind ? " " + kind : "");
  el.style.display = "block";
  clearTimeout(window.__toastT);
  window.__toastT = setTimeout(() => { el.style.display = "none"; }, 6500);
}

function fmtTime(t) {
  if (!t) return "";
  const p = (n) => String(n || 0).padStart(2, "0");
  return p(t.hours) + ":" + p(t.minutes) + ":" + p(t.seconds);
}

async function api(path, opts) {
  const r = await fetch(apiUrl(path), opts);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || ("HTTP " + r.status));
  return data;
}

function ensureHlsLib() {
  if (window.Hls || hlsLibLoaded) return Promise.resolve(Boolean(window.Hls));
  return new Promise((resolve) => {
    const s = document.createElement("script");
    s.src = apiUrl("vendor/hls.min.js");
    s.onload = () => { hlsLibLoaded = true; resolve(Boolean(window.Hls)); };
    s.onerror = () => resolve(false);
    document.head.appendChild(s);
  });
}

function unmuteInline() {
  const vid = document.getElementById("inlineVideo");
  const aud = document.getElementById("inlineAudio");
  vid.muted = false;
  aud.muted = false;
  vid.play().catch(() => {});
  document.getElementById("inlineUnmuteBtn").style.display = "none";
}

function tryStartMedia(el, label) {
  el.muted = false;
  const p = el.play();
  if (p && typeof p.catch === "function") {
    p.catch(() => {
      el.muted = true;
      el.play().catch(() => {});
      document.getElementById("inlineUnmuteBtn").style.display = "inline-flex";
      document.getElementById("inlinePlayerStatus").textContent = label + " (muted — click Unmute Audio)";
    });
  }
}

async function toggleWatchHere() {
  const wrap = document.getElementById("inlinePlayerWrap");
  if (inlineOpen) {
    return closeInlinePlayer();
  }
  if (!stateData || !stateData.disc || !stateData.disc.present) {
    return showToast("Insert a DVD or Audio CD first", "err");
  }
  inlineOpen = true;
  window.__hlsLastError = null;
  document.getElementById("inlineUnmuteBtn").style.display = "none";
  wrap.classList.add("show");
  document.getElementById("inlinePlayerStatus").textContent = "Starting HLS / Audio stream on MacBook...";

  try {
    const titleSel = document.getElementById("titleSelect").value;
    const audioSel = document.getElementById("audioSelect").value || "en";
    const r = await api("api/stream/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: stateData.disc.kind,
        title: titleSel ? parseInt(titleSel, 10) : undefined,
        audioLang: audioSel,
        transcode: true,
        bitrate: selectedBitrate(),
        waitForHls: stateData.disc.kind === "dvd",
      }),
    });
    const st = r.stream || {};
    const isCd = stateData.disc.kind === "cd";
    const vid = document.getElementById("inlineVideo");
    const aud = document.getElementById("inlineAudio");
    if (inlineHls) { inlineHls.destroy(); inlineHls = null; }

    if (isCd) {
      vid.style.display = "none";
      aud.style.display = "block";
      aud.src = apiUrl("live-audio");
      tryStartMedia(aud, "Playing CD audio live");
      document.getElementById("inlinePlayerStatus").textContent = "Playing CD audio live";
    } else {
      aud.style.display = "none";
      vid.style.display = "block";
      const hlsPath = apiUrl("hls/stream.m3u8");
      const ok = await ensureHlsLib();
      const titleLabel = "DVD Title " + (st.title || 1);
      vid.onplaying = () => {
        const dim = vid.videoWidth ? (" · " + vid.videoWidth + "x" + vid.videoHeight) : "";
        document.getElementById("inlinePlayerStatus").textContent = "Playing " + titleLabel + dim;
      };
      vid.onerror = () => {
        const err = vid.error ? ("Video error code " + vid.error.code) : "Video playback error";
        window.__hlsLastError = err;
        document.getElementById("inlinePlayerStatus").textContent = err;
      };
      if (ok && window.Hls && window.Hls.isSupported()) {
        inlineHls = new window.Hls({
          lowLatencyMode: false,
          enableWorker: true,
          liveSyncDurationCount: 2,
          liveMaxLatencyDurationCount: 6,
          maxBufferLength: 15,
          backBufferLength: 30,
          fragLoadingTimeOut: 15000,
          manifestLoadingTimeOut: 15000,
        });
        inlineHls.on(window.Hls.Events.MANIFEST_PARSED, () => tryStartMedia(vid, "Playing " + titleLabel));
        inlineHls.on(window.Hls.Events.FRAG_BUFFERED, () => {
          if (vid.paused && inlineOpen) tryStartMedia(vid, "Playing " + titleLabel);
        });
        inlineHls.on(window.Hls.Events.ERROR, (ev, data) => {
          if (!data) return;
          window.__hlsLastError = data.type + ":" + data.details + (data.fatal ? ":FATAL" : "");
          if (data.fatal) {
            if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR) {
              document.getElementById("inlinePlayerStatus").textContent = "Buffering HLS stream (" + data.details + ")...";
              inlineHls.startLoad();
            } else if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) {
              document.getElementById("inlinePlayerStatus").textContent = "Recovering stream decoder (" + data.details + ")...";
              inlineHls.recoverMediaError();
            } else {
              document.getElementById("inlinePlayerStatus").textContent = "Stream error: " + data.details;
              showToast("HLS error: " + data.details, "err");
            }
          }
        });
        inlineHls.loadSource(hlsPath);
        inlineHls.attachMedia(vid);
        document.getElementById("inlinePlayerStatus").textContent = "Loading " + titleLabel + "...";
      } else if (vid.canPlayType("application/vnd.apple.mpegurl")) {
        vid.src = hlsPath;
        tryStartMedia(vid, "Playing " + titleLabel);
        document.getElementById("inlinePlayerStatus").textContent = "Loading " + titleLabel + " (Safari HLS)...";
      } else {
        document.getElementById("inlinePlayerStatus").textContent = "Browser lacks HLS MSE support — use Open .m3u in VLC.";
      }
    }
    loadState(false);
  } catch (err) {
    window.__hlsLastError = err.message;
    document.getElementById("inlinePlayerStatus").textContent = "Stream error: " + err.message;
    showToast("Browser watch failed: " + err.message, "err");
  }
}

function closeInlinePlayer() {
  inlineOpen = false;
  document.getElementById("inlineUnmuteBtn").style.display = "none";
  if (inlineHls) { inlineHls.destroy(); inlineHls = null; }
  const vid = document.getElementById("inlineVideo");
  const aud = document.getElementById("inlineAudio");
  vid.pause();
  vid.removeAttribute("src");
  vid.load();
  aud.pause();
  aud.removeAttribute("src");
  document.getElementById("inlinePlayerWrap").classList.remove("show");
}

function buildTargetCard(t, activeId, discPresent) {
  const div = document.createElement("div");
  const isAct = activeId && activeId === t.id;
  div.className = "target-card" + (isAct ? " active" : "") + (!t.online ? " offline" : "");
  const top = document.createElement("div");
  const nm = document.createElement("div");
  nm.className = "target-name";
  nm.textContent = t.label + (isAct ? " · PLAYING" : "");
  const sub = document.createElement("div");
  sub.className = "target-sub";
  sub.textContent = (t.online ? "Online" : "Offline") + " · " + t.subtitle;
  top.appendChild(nm);
  top.appendChild(sub);

  const btnRow = document.createElement("div");
  btnRow.style.display = "flex";
  btnRow.style.gap = "6px";
  btnRow.style.flexWrap = "wrap";

  const btn = document.createElement("button");
  btn.className = isAct ? "green" : "";
  btn.textContent = isAct ? "Playing Here (Restart)" : (t.group === "android" || t.kind === "crostini" ? "Force Play" : "Play Here");
  btn.disabled = !t.online || !discPresent;
  btn.onclick = () => castDiscTo(t, isAct);
  btnRow.appendChild(btn);

  if (activeId && activeId !== t.id && t.online) {
    const moveBtn = document.createElement("button");
    moveBtn.className = "sec";
    moveBtn.textContent = "Move Here";
    moveBtn.onclick = () => switchTargetTo(t.id, t.label);
    btnRow.appendChild(moveBtn);
  }

  div.appendChild(top);
  div.appendChild(btnRow);
  return div;
}

async function switchTargetTo(targetId, label) {
  try {
    showToast("Moving playback to " + (label || targetId) + "...", "");
    await api("api/media/switch-target", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetId }),
    });
    showToast("Moved playback to " + (label || targetId), "ok");
    loadState(false);
  } catch (err) {
    showToast("Move failed: " + err.message, "err");
  }
}

async function clearProgressItem(mediaId) {
  try {
    await api("api/media/progress/" + encodeURIComponent(mediaId), { method: "DELETE" });
    showToast("Cleared saved bookmark", "ok");
    loadState(false);
  } catch (err) {
    showToast("Clear failed: " + err.message, "err");
  }
}

async function castDiscTo(target, restart, resumeMode) {
  try {
    showToast("Starting stream and force-playing on " + target.label + "...", "");
    const titleSel = document.getElementById("titleSelect").value;
    const audioSel = document.getElementById("audioSelect").value || "en";
    const tcSel = document.getElementById("transcodeSelect").value;
    const body = {
      targetId: target.id,
      source: "disc",
      title: titleSel ? parseInt(titleSel, 10) : undefined,
      audioLang: audioSel,
      bitrate: selectedBitrate(),
      restart: Boolean(restart),
      resume: resumeMode !== undefined ? resumeMode : (restart ? "restart" : "auto"),
    };
    if (tcSel === "on") body.transcode = true;
    else if (tcSel === "off") body.transcode = false;
    const r = await api("api/cast", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    showToast("Now playing on " + target.label + " (" + r.streamUrl + ")", "ok");
    loadState(false);
  } catch (err) {
    showToast("Cast failed: " + err.message, "err");
  }
}

async function castFileTo(fileRel, targetId, resumeMode) {
  const targets = (stateData && stateData.targets) || [];
  const chosen = targets.find((t) => t.id === targetId && t.online)
    || targets.find((t) => t.group === "tv" && t.online)
    || targets.find((t) => t.online);
  if (!chosen) return showToast("No online playback target found", "err");
  try {
    showToast("Casting " + fileRel + " to " + chosen.label + "...", "");
    await api("api/cast", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetId: chosen.id, source: "file", fileRel, resume: resumeMode || "auto" }),
    });
    showToast("Playing " + fileRel + " on " + chosen.label, "ok");
    loadState(false);
  } catch (err) {
    showToast("Cast failed: " + err.message, "err");
  }
}

async function control(action, extra) {
  try {
    const targetId = stateData && stateData.activeCast ? stateData.activeCast.targetId : undefined;
    await api("api/control", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetId, action, ...(extra || {}) }),
    });
    showToast("Sent " + action, "ok");
    loadState(false);
  } catch (err) {
    showToast("Control failed: " + err.message, "err");
  }
}

function setVolume(vol) {
  control("volume", { volume: parseInt(vol, 10) });
}

async function startRip(kind, format) {
  try {
    const name = document.getElementById("ripName").value.trim();
    const url = kind === "dvd" ? "api/rip/dvd" : "api/rip/cd";
    await api(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: name || undefined, format }),
    });
    showToast("Started " + kind.toUpperCase() + " rip job", "ok");
    loadState(false);
  } catch (err) {
    showToast("Rip failed: " + err.message, "err");
  }
}

async function ejectDisc() {
  const btn = document.getElementById("ejectBtn");
  btn.disabled = true;
  btn.textContent = "Ejecting...";
  closeInlinePlayer();
  try {
    showToast("Stopping readers & ejecting disc...", "");
    await api("api/eject", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    showToast("Disc ejected cleanly", "ok");
    loadState(true);
  } catch (err) {
    showToast("Eject failed: " + err.message, "err");
  } finally {
    btn.textContent = "Eject Disc";
    btn.disabled = !(stateData && stateData.disc && stateData.disc.present);
  }
}

let isSeeking = false;
let analyzerTimer = null;
let analyzerInFlight = false;
let lastAnalyzerData = null;

function fmtSec(totalSec) {
  const s = Math.max(0, Math.floor(Number(totalSec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const p = (n) => String(n).padStart(2, "0");
  return p(h) + ":" + p(m) + ":" + p(sec);
}

function selectedBitrate() {
  const el = document.getElementById("bitrateSelect");
  return el ? (parseInt(el.value, 10) || 2200) : 2200;
}

function updateBitrateButton() {
  const btn = document.getElementById("applyBitrateBtn");
  if (!btn) return;
  const st = stateData && stateData.stream;
  const diff = st && st.running && st.bitrate && Number(st.bitrate) !== selectedBitrate();
  btn.style.display = diff ? "inline-flex" : "none";
}

async function applyQualityBitrate(forcedBitrate) {
  const br = forcedBitrate || selectedBitrate();
  const sel = document.getElementById("bitrateSelect");
  if (sel && Array.from(sel.options).some((o) => Number(o.value) === Number(br))) {
    sel.value = String(br);
  }
  updateBitrateButton();
  if (!stateData || !stateData.stream || !stateData.stream.running) {
    return showToast("Selected " + (br / 1000).toFixed(1) + " Mbps for next stream", "ok");
  }
  try {
    showToast("Switching stream quality to " + (br / 1000).toFixed(1) + " Mbps...", "");
    await control("quality", { bitrate: Number(br) });
  } catch (err) {
    showToast("Quality switch failed: " + err.message, "err");
  }
}

async function toggleSourcePause() {
  const src = stateData && stateData.sourcePlayback;
  const pb = stateData && stateData.playback;
  const isPaused = Boolean((src && src.available) ? src.paused : (pb && (pb.paused || pb.speed === 0)));
  const action = isPaused ? "resume" : "pause";
  await control(action);
  if (inlineOpen) {
    const vid = document.getElementById("inlineVideo");
    const aud = document.getElementById("inlineAudio");
    if (action === "pause") { vid.pause(); aud.pause(); }
    else { vid.play().catch(() => {}); aud.play().catch(() => {}); }
  }
}

function cycleRate() {
  const src = stateData && stateData.sourcePlayback;
  const cur = (src && src.available && src.rate) ? Number(src.rate) : 1;
  const steps = [1, 1.25, 1.5, 2];
  const idx = steps.findIndex((x) => Math.abs(x - cur) < 0.1);
  const next = steps[(idx + 1) % steps.length];
  control("rate", { rate: next });
}

function kv(parent, k, v) {
  const row = document.createElement("div");
  row.className = "kv-row";
  const kEl = document.createElement("span");
  kEl.className = "kv-k";
  kEl.textContent = k;
  const vEl = document.createElement("span");
  vEl.className = "kv-v";
  vEl.textContent = v;
  row.appendChild(kEl);
  row.appendChild(vEl);
  parent.appendChild(row);
}

function renderSparkline(hist) {
  const svg = document.getElementById("analyzerSpark");
  const NS = "http://www.w3.org/2000/svg";
  while (svg.firstChild) svg.removeChild(svg.firstChild);
  document.getElementById("sparkSamples").textContent = (hist ? hist.length : 0) + " samples";
  if (!hist || !hist.length) return;
  const W = 260, H = 76, PAD = 6;
  const grid = document.createElementNS(NS, "line");
  grid.setAttribute("x1", "0"); grid.setAttribute("x2", String(W));
  grid.setAttribute("y1", String(H / 2)); grid.setAttribute("y2", String(H / 2));
  grid.setAttribute("stroke", "#1e293b"); grid.setAttribute("stroke-dasharray", "3 3");
  svg.appendChild(grid);

  const vals = [];
  for (const s of hist) {
    if (typeof s.rttMs === "number") vals.push(s.rttMs);
    if (typeof s.jitterMs === "number") vals.push(s.jitterMs);
    if (typeof s.streamMbps === "number") vals.push(s.streamMbps * 10);
  }
  const maxV = Math.max(40, ...vals);
  const drawSeries = (getter, color) => {
    const pts = [];
    hist.forEach((s, i) => {
      const val = getter(s);
      if (typeof val !== "number") return;
      const x = hist.length === 1 ? W / 2 : PAD + (i / (hist.length - 1)) * (W - PAD * 2);
      const y = H - PAD - (Math.min(val, maxV) / maxV) * (H - PAD * 2);
      pts.push(x.toFixed(1) + "," + y.toFixed(1));
    });
    if (pts.length >= 1) {
      if (pts.length === 1) pts.push((W - PAD).toFixed(1) + "," + pts[0].split(",")[1]);
      const pl = document.createElementNS(NS, "polyline");
      pl.setAttribute("fill", "none");
      pl.setAttribute("stroke", color);
      pl.setAttribute("stroke-width", "2");
      pl.setAttribute("points", pts.join(" "));
      svg.appendChild(pl);
    }
  };
  drawSeries((s) => s.rttMs, "#38bdf8");
  drawSeries((s) => s.jitterMs, "#f59e0b");
  drawSeries((s) => (typeof s.streamMbps === "number" ? s.streamMbps * 10 : null), "#10b981");
}

function renderAnalyzer(a) {
  lastAnalyzerData = a;
  const diag = a.diagnosis || { grade: "warn", score: 0, summary: "", issues: [] };
  const pill = document.getElementById("analyzerScorePill");
  const label = diag.grade === "good" ? "GOOD" : diag.grade === "critical" ? "BOTTLENECK" : "WARN";
  pill.textContent = label + " · " + diag.score + "/100";
  pill.className = "score-pill " + diag.grade;
  document.getElementById("analyzerSummary").textContent = diag.summary || "";

  const issuesEl = document.getElementById("analyzerIssues");
  issuesEl.innerHTML = "";
  for (const iss of diag.issues || []) {
    const div = document.createElement("div");
    div.className = "issue-item " + (iss.severity || "warn");
    div.textContent = "[" + (iss.area || "diag").toUpperCase() + "] " + iss.title + " (" + iss.detail + ") — Fix: " + iss.fix;
    issuesEl.appendChild(div);
  }

  const net = a.network || {};
  const src = a.source || {};
  const tgt = a.target || {};
  const tp = tgt.throughput;
  const hls = src.hls;

  const netBox = document.getElementById("diagNet");
  netBox.innerHTML = "";
  kv(netBox, "Target IP", tgt.lanIp || "n/a");
  kv(netBox, "Ping Avg / Max", typeof net.avgMs === "number" ? (net.avgMs + " / " + net.maxMs + " ms") : (net.error || "n/a"));
  kv(netBox, "Jitter (stddev)", typeof net.jitterMs === "number" ? (net.jitterMs + " ms") : "n/a");
  kv(netBox, "Packet Loss", typeof net.lossPct === "number" ? (net.lossPct + "%") : "n/a");
  const streamMbps = (hls && hls.streamBitrateMbps) || ((src.configuredBitrateKbps || 2200) / 1000);
  kv(netBox, "TCP Speed", tp ? (tp.throughputMbps + " Mbps (" + (tp.throughputMbps / streamMbps).toFixed(1) + "x)") : "Click Run Speed Test");

  const macBox = document.getElementById("diagMac");
  macBox.innerHTML = "";
  const wf = src.wifi;
  kv(macBox, "Wi-Fi RSSI / SNR", wf ? (wf.rssi + " dBm / " + wf.snr + " dB") : (src.platform || "n/a"));
  kv(macBox, "Wi-Fi TX / Ch", wf ? ((wf.txRateMbps || "?") + " Mbps · ch " + (wf.channel || "?")) : "n/a");
  kv(macBox, "VLC CPU / RSS", typeof src.vlcCpuPct === "number" ? (src.vlcCpuPct + "% · " + src.vlcRssMb + " MB") : "idle");
  kv(macBox, "Thermal Limit", (src.cpuSpeedLimit || 100) + "% · load " + src.load1);
  kv(macBox, "Live HLS Rate", hls ? (hls.streamBitrateMbps + " Mbps (" + hls.segmentCount + " segs)") : "idle");
  kv(macBox, "Seg Avg / Target", hls ? (hls.avgSegSec + "s / " + hls.targetDuration + "s" + (hls.targetDurationCompliant ? "" : " !")) : "n/a");

  const tgtBox = document.getElementById("diagTarget");
  tgtBox.innerHTML = "";
  kv(tgtBox, "Link", (tgt.iface || "n/a") + (tgt.linkSpeed ? (" · " + tgt.linkSpeed) : ""));
  kv(tgtBox, "RX Drops / Errs", tgt.online ? ((tgt.rxDrop || 0) + " / " + (tgt.rxErrs || 0)) : "offline");
  kv(tgtBox, "Temp / Load", (typeof tgt.tempC === "number" ? tgt.tempC + "°C" : "n/a") + " · " + (tgt.load1 ?? "n/a"));
  kv(tgtBox, "Throttled", tgt.throttled || "n/a");
  const k = tgt.kodi;
  kv(tgtBox, "Kodi Cache / FPS", k ? ((k.cacheLevel ?? "n/a") + "% · " + (k.fps ?? "n/a") + " fps") : (tgt.mediaStatus && tgt.mediaStatus.playing ? (tgt.mediaStatus.videoWidth + "x" + tgt.mediaStatus.videoHeight) : "idle"));
  kv(tgtBox, "Decoder", k ? (k.videoDecoder || "idle") : (tgt.kind || "n/a"));

  renderSparkline(a.history || []);
}

async function runAnalyzer(probeSpeed) {
  if (analyzerInFlight) return;
  analyzerInFlight = true;
  const targetId = document.getElementById("analyzerTargetSelect").value || "";
  const btn = document.getElementById(probeSpeed ? "analyzeSpeedBtn" : "analyzeNowBtn");
  const prevTxt = btn.textContent;
  btn.disabled = true;
  btn.textContent = probeSpeed ? "Testing..." : "Analyzing...";
  try {
    const data = await api("api/analyzer?targetId=" + encodeURIComponent(targetId) + "&probeSpeed=" + (probeSpeed ? "1" : "0"));
    renderAnalyzer(data);
  } catch (err) {
    showToast("Analyzer failed: " + err.message, "err");
  } finally {
    btn.disabled = false;
    btn.textContent = prevTxt;
    analyzerInFlight = false;
  }
}

function toggleAnalyzerMonitor() {
  const btn = document.getElementById("analyzeMonitorBtn");
  if (analyzerTimer) {
    clearInterval(analyzerTimer);
    analyzerTimer = null;
    btn.textContent = "Live Monitor (3s)";
    btn.className = "sec";
    return;
  }
  btn.textContent = "Stop Monitor";
  btn.className = "green";
  runAnalyzer(false);
  analyzerTimer = setInterval(() => runAnalyzer(false), 3000);
}

(function wireSeekSlider() {
  const s = document.getElementById("seekSlider");
  if (!s) return;
  s.addEventListener("pointerdown", () => { isSeeking = true; });
  s.addEventListener("mousedown", () => { isSeeking = true; });
  s.addEventListener("touchstart", () => { isSeeking = true; }, { passive: true });
  s.addEventListener("input", () => {
    isSeeking = true;
    document.getElementById("npElapsed").textContent = fmtSec(s.value);
  });
  s.addEventListener("change", () => {
    isSeeking = false;
    control("seek", { positionSec: Number(s.value) });
  });
})();

function render(d) {
  stateData = d;
  const disc = d.disc || {};
  const stream = d.stream || {};
  const src = d.sourcePlayback || {};
  const cast = d.activeCast || null;
  const pb = d.playback || null;

  const discPill = document.getElementById("discPill");
  const streamPill = document.getElementById("streamPill");
  if (disc.present) {
    discPill.textContent = disc.probingDetails
      ? (disc.kind || "disc").toUpperCase() + " · Scanning titles..."
      : (disc.kind || "disc").toUpperCase() + " Ready";
    discPill.className = disc.probingDetails ? "pill scan" : "pill disc";
  } else {
    discPill.textContent = "No Disc Inserted";
    discPill.className = "pill";
  }
  if (stream.running) {
    const mbpsTag = stream.bitrate ? (" · " + (stream.bitrate / 1000).toFixed(1) + "M") : "";
    streamPill.textContent = "Streaming :" + stream.port + (stream.hlsReady ? " (TS+HLS)" : stream.transcode ? " (H.264)" : "") + mbpsTag;
    streamPill.className = "pill live";
  } else {
    streamPill.textContent = "Stream idle";
    streamPill.className = "pill";
  }
  const busPill = document.getElementById("busPill");
  if (busPill) {
    const mq = d.mqtt || {};
    if (mq.connected) {
      busPill.textContent = "Bus: " + (mq.activeHost || "MQTT");
      busPill.className = "pill live";
    } else {
      busPill.textContent = mq.disabled ? "Bus: Local" : "Bus: Reconnecting";
      busPill.className = "pill";
    }
  }
  updateBitrateButton();

  document.getElementById("ejectBtn").disabled = !disc.present;
  const mobEject = document.getElementById("mobEjectBtn");
  if (mobEject) mobEject.disabled = !disc.present;
  const sheetEject = document.getElementById("sheetEjectBtn");
  if (sheetEject) sheetEject.disabled = !disc.present;
  document.getElementById("watchHereBtn").disabled = !disc.present;
  document.getElementById("ripDvdBtn").disabled = !disc.present || disc.kind !== "dvd";

  const mobSub = document.getElementById("mobDiscSub");
  const mobDot = document.getElementById("mobDiscDot");
  if (mobSub && mobDot) {
    if (stream.running) {
      mobSub.textContent = "Streaming :" + stream.port + " · " + (disc.label || "Live");
      mobDot.className = "dot";
    } else if (disc.present) {
      mobSub.textContent = (disc.label || "Disc Ready") + " · " + (disc.kind || "disc").toUpperCase();
      mobDot.className = "dot disc";
    } else {
      mobSub.textContent = "SuperDrive idle · Insert DVD/CD";
      mobDot.className = "dot idle";
    }
  }
  const sStream = document.getElementById("sheetStreamMeta");
  if (sStream) sStream.textContent = streamPill.textContent;
  const sBus = document.getElementById("sheetBusMeta");
  if (sBus && busPill) sBus.textContent = busPill.textContent;
  const onlineCount = (d.targets || []).filter((t) => t.online).length;
  const tBadge = document.getElementById("mobTargetsBadge");
  if (tBadge) {
    tBadge.style.display = onlineCount > 0 ? "inline-flex" : "none";
    tBadge.textContent = String(onlineCount);
  }

  const titleEl = document.getElementById("discTitle");
  const metaEl = document.getElementById("discMeta");
  const dvdCtrl = document.getElementById("dvdControls");
  if (disc.present) {
    titleEl.textContent = disc.label || "Inserted Disc";
    const parts = [disc.type || disc.kind.toUpperCase(), disc.spaceUsedText, disc.device];
    if (disc.probingDetails) parts.push("scanning DVD chapters...");
    else if (disc.kind === "dvd" && disc.titles && disc.titles.length) parts.push(disc.titles.length + " titles detected");
    else if (disc.kind === "cd" && disc.tracks && disc.tracks.length) parts.push(disc.tracks.length + " audio tracks");
    metaEl.textContent = parts.filter(Boolean).join(" · ");
  } else {
    titleEl.textContent = "Insert a DVD or Audio CD into the MacBook Pro";
    metaEl.textContent = (disc.vendorProduct || "SuperDrive") + " · waiting for media";
  }

  const resumeBanner = document.getElementById("resumeBanner");
  const rc = d.resumeCandidate || null;
  if (disc.present && rc && !stream.running) {
    resumeBanner.style.display = "flex";
    resumeBanner.innerHTML = "";
    const infoDiv = document.createElement("div");
    infoDiv.style.flex = "1";
    infoDiv.style.minWidth = "220px";
    const strong = document.createElement("div");
    strong.style.fontWeight = "700";
    strong.style.fontSize = "13px";
    strong.textContent = "Resume available: " + fmtSec(rc.positionSec) + (rc.durationSec ? " / " + fmtSec(rc.durationSec) : "") + " (" + (rc.progressPct || 0) + "%)";
    const sub = document.createElement("div");
    sub.className = "muted";
    const tgtObj = (d.targets || []).find((x) => x.id === rc.lastTargetId);
    sub.textContent = (rc.subtitle ? rc.subtitle + " · " : "") + (tgtObj ? "Last on " + tgtObj.label : "");
    const bar = document.createElement("div");
    bar.className = "progress-bar";
    const fill = document.createElement("div");
    fill.className = "progress-fill";
    fill.style.width = Math.min(100, rc.progressPct || 0) + "%";
    bar.appendChild(fill);
    infoDiv.appendChild(strong);
    infoDiv.appendChild(sub);
    infoDiv.appendChild(bar);

    const acts = document.createElement("div");
    acts.style.display = "flex";
    acts.style.gap = "8px";
    acts.style.flexWrap = "wrap";
    const defaultTgt = (tgtObj && tgtObj.online ? tgtObj : (d.targets || []).find((x) => x.online && x.group === "tv") || (d.targets || []).find((x) => x.online));
    if (defaultTgt) {
      const resBtn = document.createElement("button");
      resBtn.className = "green";
      resBtn.textContent = "Resume on " + defaultTgt.label.split("(")[0].trim() + " (" + fmtSec(rc.resumeSec) + ")";
      resBtn.onclick = () => castDiscTo(defaultTgt, false, "auto");
      acts.appendChild(resBtn);
      const ovBtn = document.createElement("button");
      ovBtn.className = "sec";
      ovBtn.textContent = "Start Over";
      ovBtn.onclick = () => castDiscTo(defaultTgt, true, "restart");
      acts.appendChild(ovBtn);
    }
    const clrBtn = document.createElement("button");
    clrBtn.className = "sec";
    clrBtn.textContent = "Clear";
    clrBtn.onclick = () => clearProgressItem(rc.mediaId);
    acts.appendChild(clrBtn);
    resumeBanner.appendChild(infoDiv);
    resumeBanner.appendChild(acts);
  } else {
    resumeBanner.style.display = "none";
  }

  const contCard = document.getElementById("continueCard");
  const contGrid = document.getElementById("continueGrid");
  const recentList = (d.recentProgress || []).slice(0, 6);
  if (recentList.length) {
    contCard.style.display = "block";
    contGrid.innerHTML = "";
    for (const item of recentList) {
      const card = document.createElement("div");
      card.className = "continue-card";
      const top = document.createElement("div");
      const tit = document.createElement("div");
      tit.style.fontWeight = "700";
      tit.style.fontSize = "13px";
      tit.textContent = item.title;
      const meta = document.createElement("div");
      meta.className = "muted";
      meta.textContent = (item.subtitle || item.sourceKind || "") + " · " + fmtSec(item.positionSec) + (item.durationSec ? " / " + fmtSec(item.durationSec) : "");
      const bar = document.createElement("div");
      bar.className = "progress-bar";
      const fill = document.createElement("div");
      fill.className = "progress-fill";
      fill.style.width = Math.min(100, item.progressPct || 0) + "%";
      bar.appendChild(fill);
      top.appendChild(tit);
      top.appendChild(meta);
      top.appendChild(bar);

      const row = document.createElement("div");
      row.style.display = "flex";
      row.style.gap = "6px";
      row.style.flexWrap = "wrap";
      const isFile = item.sourceKind === "file" && item.mediaId && item.mediaId.startsWith("file:");
      const tgt = (d.targets || []).find((x) => x.id === item.lastTargetId && x.online)
        || (d.targets || []).find((x) => x.online && x.group === "tv")
        || (d.targets || []).find((x) => x.online);
      if (isFile && tgt) {
        const rBtn = document.createElement("button");
        rBtn.className = "xs green";
        rBtn.textContent = "Resume";
        rBtn.onclick = () => castFileTo(item.mediaId.slice(5), tgt.id, "auto");
        row.appendChild(rBtn);
      } else if (!isFile && disc.present && d.mediaIdentity && item.containerId === d.mediaIdentity.containerId && tgt) {
        const rBtn = document.createElement("button");
        rBtn.className = "xs green";
        rBtn.textContent = "Resume Disc";
        rBtn.onclick = () => castDiscTo(tgt, false, "auto");
        row.appendChild(rBtn);
      } else if (!isFile) {
        const tag = document.createElement("span");
        tag.className = "muted";
        tag.textContent = "Insert disc to resume";
        row.appendChild(tag);
      }
      const xBtn = document.createElement("button");
      xBtn.className = "xs sec";
      xBtn.textContent = "Clear";
      xBtn.onclick = () => clearProgressItem(item.mediaId);
      row.appendChild(xBtn);
      card.appendChild(top);
      card.appendChild(row);
      contGrid.appendChild(card);
    }
  } else {
    contCard.style.display = "none";
  }

  if (disc.present && disc.kind === "dvd") {
    dvdCtrl.style.display = "flex";
    const tSel = document.getElementById("titleSelect");
    const prevT = tSel.value;
    tSel.innerHTML = "";
    const titleList = (disc.titles && disc.titles.length)
      ? disc.titles
      : [{ number: disc.selectedTitle || 1, length: disc.probingDetails ? "scanning..." : "auto", chapters: "?" }];
    for (const t of titleList) {
      const opt = document.createElement("option");
      opt.value = String(t.number);
      opt.textContent = "Title " + t.number + " (" + t.length + ", " + t.chapters + " ch)" + (t.number === disc.selectedTitle ? " ★ Main" : "");
      tSel.appendChild(opt);
    }
    if (prevT && Array.from(tSel.options).some((o) => o.value === prevT)) tSel.value = prevT;
    else if (disc.selectedTitle) tSel.value = String(disc.selectedTitle);

    const aSel = document.getElementById("audioSelect");
    const prevA = aSel.value;
    aSel.innerHTML = "";
    for (const a of disc.audioLanguages || [{ code: "en", name: "English" }]) {
      const opt = document.createElement("option");
      opt.value = a.code;
      opt.textContent = a.name + " (" + a.code + ")";
      aSel.appendChild(opt);
    }
    if (prevA && Array.from(aSel.options).some((o) => o.value === prevA)) aSel.value = prevA;
  } else {
    dvdCtrl.style.display = "none";
  }

  const activeId = (pb && pb.playing && pb.targetId) || (cast && cast.targetId) || null;
  const errBox = document.getElementById("targetsErrorBox");
  if (d.targetsError && !(d.targets && d.targets.length)) {
    errBox.style.display = "block";
    errBox.textContent = "Could not load cluster targets: " + d.targetsError;
  } else {
    errBox.style.display = "none";
  }

  const tvBox = document.getElementById("tvTargets");
  const deskBox = document.getElementById("desktopTargets");
  const andBox = document.getElementById("androidTargets");
  tvBox.innerHTML = "";
  deskBox.innerHTML = "";
  andBox.innerHTML = "";
  for (const t of d.targets || []) {
    const card = buildTargetCard(t, activeId, Boolean(disc.present));
    if (t.group === "tv") tvBox.appendChild(card);
    else if (t.group === "desktop") deskBox.appendChild(card);
    else andBox.appendChild(card);
  }
  if (!tvBox.children.length) tvBox.innerHTML = '<div class="muted">No TV devices found in cluster inventory.</div>';
  if (!deskBox.children.length) deskBox.innerHTML = '<div class="muted">No desktop displays found in cluster inventory.</div>';
  if (!andBox.children.length) andBox.innerHTML = '<div class="muted">No Android devices found in cluster inventory.</div>';

  const anSel = document.getElementById("analyzerTargetSelect");
  if (anSel && (d.targets || []).length) {
    const prevAn = anSel.value;
    anSel.innerHTML = "";
    for (const t of d.targets || []) {
      const opt = document.createElement("option");
      opt.value = t.id;
      opt.textContent = t.label + (t.online ? "" : " (offline)");
      anSel.appendChild(opt);
    }
    if (prevAn && Array.from(anSel.options).some((o) => o.value === prevAn)) anSel.value = prevAn;
    else if (activeId && Array.from(anSel.options).some((o) => o.value === activeId)) anSel.value = activeId;
    else if (anSel.options.length) anSel.selectedIndex = 0;
  }

  document.getElementById("stopAllBtn").style.display = (stream.running || (pb && pb.playing)) ? "inline-flex" : "none";

  const activeSess = (d.sessions && d.sessions[0]) || null;
  const np = document.getElementById("nowPlaying");
  if (stream.running || (pb && pb.playing) || cast || src.available || activeSess) {
    np.classList.add("show");
    document.body.classList.add("has-now-playing");
    const tgtName = (activeSess && activeSess.targetLabel) || (pb && pb.targetLabel) || (cast && cast.targetLabel) || "MacBook Stream";
    const mediaTit = (activeSess && activeSess.media && activeSess.media.title) || disc.label || (cast && cast.mediaTitle) || "Playing";
    document.getElementById("npTitle").textContent = mediaTit + " → " + tgtName;
    const npMobTitle = document.getElementById("npMobTitle");
    if (npMobTitle) npMobTitle.textContent = mediaTit + " → " + tgtName;
    const isPaused = Boolean(src.available ? src.paused : activeSess ? activeSess.state === "paused" : (pb && (pb.paused || pb.speed === 0)));
    const pauseBtn = document.getElementById("npPauseBtn");
    pauseBtn.innerHTML = isPaused ? "&#9654; Resume" : "&#9208; Pause";
    pauseBtn.className = isPaused ? "green" : "amber";
    const mobPauseBtn = document.getElementById("npMobPauseBtn");
    if (mobPauseBtn) {
      mobPauseBtn.innerHTML = isPaused ? "&#9654;" : "&#9208;";
      mobPauseBtn.className = isPaused ? "green xs" : "amber xs";
    }
    const curRate = (src.available && src.rate) ? Number(src.rate) : (activeSess && activeSess.rate) || 1;
    document.getElementById("npRateBtn").textContent = "Speed: " + curRate + "x";

    const scrubRow = document.getElementById("scrubRow");
    const effLen = src.available && src.length > 0 ? src.length : (activeSess && activeSess.durationSec > 0 ? activeSess.durationSec : 0);
    const effPos = src.available && src.length > 0 ? (src.time || 0) : (activeSess ? (activeSess.positionSec || 0) : 0);
    if (effLen > 0) {
      scrubRow.style.display = "flex";
      const slider = document.getElementById("seekSlider");
      slider.max = String(Math.max(1, Math.floor(effLen)));
      if (!isSeeking) {
        slider.value = String(Math.min(Math.floor(effPos), Math.floor(effLen)));
        document.getElementById("npElapsed").textContent = fmtSec(effPos);
      }
      document.getElementById("npTotal").textContent = fmtSec(effLen);
    } else {
      scrubRow.style.display = "none";
    }

    const meta = [];
    meta.push(isPaused ? "PAUSED" : "PLAYING");
    if (src.available && src.chapter !== null) {
      meta.push("Ch " + (src.chapter + 1) + (src.chapters ? "/" + src.chapters : ""));
    } else if (pb && pb.time) {
      meta.push(fmtTime(pb.time));
    }
    if (stream.bitrate) meta.push((stream.bitrate / 1000).toFixed(1) + " Mbps");
    if (pb && pb.video && pb.video.codec) meta.push(pb.video.codec.toUpperCase() + (pb.video.width ? " " + pb.video.width + "x" + pb.video.height : ""));
    if (pb && pb.audio && pb.audio.codec) meta.push(pb.audio.codec.toUpperCase());
    const metaStr = meta.join(" · ") || (cast && cast.streamUrl) || "";
    document.getElementById("npMeta").textContent = metaStr;
    const npMobMeta = document.getElementById("npMobMeta");
    if (npMobMeta) npMobMeta.textContent = metaStr;
    if (pb && typeof pb.volume === "number") document.getElementById("volSlider").value = String(pb.volume);
  } else {
    np.classList.remove("show", "np-expanded");
    document.body.classList.remove("has-now-playing");
  }

  const j = d.ripJob || {};
  const ripMeta = document.getElementById("ripMeta");
  const ripLog = document.getElementById("ripLog");
  if (j.running) {
    ripMeta.textContent = "Ripping (" + j.action + ") since " + j.startedAt;
    ripLog.style.display = "block";
    ripLog.textContent = j.log || "";
  } else if (j.action) {
    ripMeta.textContent = "Last rip: " + j.action + " (exit=" + j.exitCode + ")";
    ripLog.style.display = j.log ? "block" : "none";
    ripLog.textContent = j.log || "";
  } else {
    ripMeta.textContent = "";
    ripLog.style.display = "none";
  }

  const files = (d.files || []).filter((f) => f.isPlayable);
  document.getElementById("libraryEmpty").style.display = files.length ? "none" : "block";
  document.getElementById("libraryTable").style.display = files.length ? "table" : "none";
  const tbody = document.getElementById("libraryBody");
  tbody.innerHTML = "";
  const onlineTargets = (d.targets || []).filter((t) => t.online);
  for (const f of files) {
    const tr = document.createElement("tr");
    const td1 = document.createElement("td");
    td1.setAttribute("data-label", "File");
    const code = document.createElement("code");
    code.textContent = f.rel;
    td1.appendChild(code);
    const fp = f.progress;
    if (fp && !fp.completed && fp.positionSec >= 15) {
      const pTxt = document.createElement("div");
      pTxt.className = "muted";
      pTxt.textContent = "Saved: " + fmtSec(fp.positionSec) + (fp.durationSec ? " / " + fmtSec(fp.durationSec) + " (" + fp.progressPct + "%)" : "");
      const pBar = document.createElement("div");
      pBar.className = "progress-bar";
      pBar.style.maxWidth = "220px";
      const pFill = document.createElement("div");
      pFill.className = "progress-fill";
      pFill.style.width = Math.min(100, fp.progressPct || 0) + "%";
      pBar.appendChild(pFill);
      td1.appendChild(pTxt);
      td1.appendChild(pBar);
    }
    const td2 = document.createElement("td");
    td2.setAttribute("data-label", "Size");
    td2.textContent = f.sizeMB + " MB";
    const td3 = document.createElement("td");
    td3.setAttribute("data-label", "Cast & Actions");
    td3.style.display = "flex";
    td3.style.flexWrap = "wrap";
    td3.style.gap = "8px";
    const sel = document.createElement("select");
    for (const t of onlineTargets) {
      const opt = document.createElement("option");
      opt.value = t.id;
      opt.textContent = t.label;
      sel.appendChild(opt);
    }
    if (fp && fp.lastTargetId && Array.from(sel.options).some((o) => o.value === fp.lastTargetId)) {
      sel.value = fp.lastTargetId;
    }
    const castBtn = document.createElement("button");
    castBtn.className = fp && !fp.completed && fp.positionSec >= 15 ? "green" : "";
    castBtn.textContent = fp && !fp.completed && fp.positionSec >= 15 ? "Resume" : "Force Play";
    castBtn.disabled = !onlineTargets.length;
    castBtn.onclick = () => castFileTo(f.rel, sel.value, "auto");
    const dl = document.createElement("a");
    dl.className = "btn sec";
    dl.href = apiUrl("media/" + f.rel.split("/").map(encodeURIComponent).join("/"));
    dl.textContent = "Open";
    if (onlineTargets.length) td3.appendChild(sel);
    td3.appendChild(castBtn);
    td3.appendChild(dl);
    tr.appendChild(td1);
    tr.appendChild(td2);
    tr.appendChild(td3);
    tbody.appendChild(tr);
  }
}

async function loadState(refreshDisc) {
  if (pollInFlight && !refreshDisc) return;
  pollInFlight = true;
  clearTimeout(pollTimer);
  try {
    const data = await api("api/state" + (refreshDisc ? "?refresh=1" : ""));
    render(data);
  } catch (err) {
    showToast("Status refresh error: " + err.message, "err");
    document.getElementById("targetsErrorBox").style.display = "block";
    document.getElementById("targetsErrorBox").textContent = "Status check error (" + apiUrl("api/state") + "): " + err.message;
  } finally {
    pollInFlight = false;
    const fast = stateData && ((stateData.disc && stateData.disc.probingDetails) || stateData.activeCast || (stateData.stream && stateData.stream.running) || (stateData.ripJob && stateData.ripJob.running));
    pollTimer = setTimeout(() => loadState(false), fast ? 2500 : 5000);
  }
}

function connectUiEvents() {
  try {
    const es = new EventSource(apiUrl("api/events"));
    const refreshSoon = () => {
      clearTimeout(window.__sseReloadT);
      window.__sseReloadT = setTimeout(() => loadState(false), 150);
    };
    es.addEventListener("session", refreshSoon);
    es.addEventListener("disc", refreshSoon);
    es.addEventListener("progress", refreshSoon);
    es.addEventListener("mqtt", refreshSoon);
  } catch {}
}

// Smooth 1s client-side elapsed timer interpolation from clockAnchorMs
setInterval(() => {
  if (isSeeking || !stateData) return;
  const sess = stateData.sessions && stateData.sessions[0];
  if (!sess || sess.state !== "playing" || !sess.clockAnchorMs || !(sess.durationSec > 0)) return;
  const dt = Math.max(0, (Date.now() - sess.clockAnchorMs) / 1000) * (sess.rate || 1);
  const estPos = Math.min(sess.durationSec, Math.floor((sess.positionSec || 0) + dt));
  const slider = document.getElementById("seekSlider");
  const elapsed = document.getElementById("npElapsed");
  if (slider && elapsed) {
    slider.value = String(estPos);
    elapsed.textContent = fmtSec(estPos);
  }
}, 1000);

connectUiEvents();
loadState(false);
