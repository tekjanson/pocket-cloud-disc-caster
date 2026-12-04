"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const disc = require("./disc");
const caster = require("./caster");

const HISTORY_LIMIT = 30;
const historyByTarget = new Map();

function runLocal(bin, args, timeoutMs = 4500) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: String(stdout || ""),
        stderr: String(stderr || ""),
      });
    });
  });
}

function parseAirportOutput(raw) {
  const txt = String(raw || "");
  if (!txt.trim()) return null;
  const num = (re) => {
    const m = txt.match(re);
    return m ? parseFloat(m[1]) : null;
  };
  const str = (re) => {
    const m = txt.match(re);
    return m ? m[1].trim() : null;
  };
  const rssi = num(/agrCtlRSSI:\s*(-?\d+)/i);
  const noise = num(/agrCtlNoise:\s*(-?\d+)/i);
  const txRateMbps = num(/lastTxRate:\s*(\d+)/i);
  const maxRateMbps = num(/maxRate:\s*(\d+)/i);
  const ssid = str(/^\s*SSID:\s*(.+)$/im);
  const bssid = str(/^\s*BSSID:\s*(.+)$/im);
  const channel = str(/^\s*channel:\s*(.+)$/im);
  const state = str(/^\s*state:\s*(.+)$/im);
  if (rssi === null && txRateMbps === null && !ssid) return null;
  return {
    ssid,
    bssid,
    channel,
    state,
    rssi,
    noise,
    snr: rssi !== null && noise !== null ? Number((rssi - noise).toFixed(1)) : null,
    txRateMbps,
    maxRateMbps,
  };
}

function parsePingOutput(raw) {
  const txt = String(raw || "");
  const statsM = txt.match(/(\d+)\s+packets\s+transmitted,\s+(\d+)\s+(?:packets\s+)?received.*?(\d+(?:\.\d+)?)%\s+packet\s+loss/i);
  const rttM = txt.match(/min\/avg\/max\/(?:stddev|mdev)\s*=\s*([0-9.]+)\/([0-9.]+)\/([0-9.]+)\/([0-9.]+)\s*ms/i);
  if (!statsM && !rttM) return null;
  return {
    transmitted: statsM ? parseInt(statsM[1], 10) : null,
    received: statsM ? parseInt(statsM[2], 10) : null,
    lossPct: statsM ? parseFloat(statsM[3]) : null,
    minMs: rttM ? parseFloat(rttM[1]) : null,
    avgMs: rttM ? parseFloat(rttM[2]) : null,
    maxMs: rttM ? parseFloat(rttM[3]) : null,
    jitterMs: rttM ? parseFloat(rttM[4]) : null,
  };
}

async function measurePing(ip, count = 5) {
  const targetIp = String(ip || "").trim();
  if (!/^[0-9]{1,3}(?:\.[0-9]{1,3}){3}$/.test(targetIp)) {
    return { error: "Invalid IPv4 address" };
  }
  const args =
    process.platform === "darwin"
      ? ["-c", String(count), "-i", "0.2", targetIp]
      : ["-c", String(count), "-i", "0.2", "-W", "1", targetIp];
  const bin = process.platform === "darwin" ? "/sbin/ping" : "ping";
  const r = await runLocal(bin, args, 5000);
  const parsed = parsePingOutput(r.stdout + "\n" + r.stderr);
  return parsed || { error: (r.stderr || r.stdout || "Ping failed").trim() };
}

function inspectLiveHlsMetrics(streamState) {
  if (!streamState || !streamState.running) return null;
  const hlsDir = disc.HLS_DIR;
  let raw = "";
  try {
    raw = fs.readFileSync(path.join(hlsDir, "stream.m3u8"), "utf8");
  } catch {
    return null;
  }
  const filtered = disc.filterValidHlsPlaylist(raw, hlsDir);
  const segs = filtered.segments || [];
  let totalBytes = 0;
  let totalDur = 0;
  let maxSegSec = 0;
  let newestMtimeMs = 0;
  for (const s of segs) {
    totalBytes += s.size || 0;
    totalDur += s.dur || 0;
    if ((s.dur || 0) > maxSegSec) maxSegSec = s.dur;
    try {
      const mtime = fs.statSync(path.join(hlsDir, path.basename(s.uri))).mtimeMs;
      if (mtime > newestMtimeMs) newestMtimeMs = mtime;
    } catch {}
  }
  const streamBitrateMbps = totalDur > 0 ? Number(((totalBytes * 8) / totalDur / 1e6).toFixed(2)) : null;
  const avgSegSec = segs.length > 0 ? Number((totalDur / segs.length).toFixed(2)) : null;
  return {
    segmentCount: filtered.validCount,
    droppedStubs: filtered.droppedCount,
    targetDuration: filtered.targetDuration,
    mediaSequence: filtered.mediaSequence,
    avgSegSec,
    maxSegSec: segs.length > 0 ? Number(maxSegSec.toFixed(2)) : null,
    targetDurationCompliant: segs.length > 0 ? maxSegSec <= (filtered.targetDuration || 4) + 0.25 : true,
    newestSegAgeMs: newestMtimeMs ? Math.max(0, Math.round(Date.now() - newestMtimeMs)) : null,
    streamBitrateMbps,
  };
}

function inspectVlcLogTail() {
  const logPath = path.join(os.homedir(), ".cluster", "logs", "media-stream.log");
  try {
    const st = fs.statSync(logPath);
    const start = Math.max(0, st.size - 8192);
    const fd = fs.openSync(logPath, "r");
    const buf = Buffer.alloc(st.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    const tail = buf.toString("utf8");
    const auhalMatches = tail.match(/auhal audio output error/gi) || [];
    const deadlockMatches = tail.match(/buffer deadlock prevented/gi) || [];
    const latePcrMatches = tail.match(/ES_OUT_SET_\(GROUP_\)PCR is called too late/gi) || [];
    return {
      auhalErrors: auhalMatches.length,
      bufferDeadlocks: deadlockMatches.length,
      latePcr: latePcrMatches.length,
    };
  } catch {
    return { auhalErrors: 0, bufferDeadlocks: 0, latePcr: 0 };
  }
}

async function collectSourceMetrics() {
  const stream = disc.readStreamState();
  let wifi = null;
  let cpuSpeedLimit = 100;
  let vlcCpuPct = null;
  let vlcRssMb = null;
  let netErrors = null;

  if (process.platform === "darwin") {
    const [airportRes, thermRes, netRes, psRes] = await Promise.all([
      runLocal("/System/Library/PrivateFrameworks/Apple80211.framework/Versions/Current/Resources/airport", ["-I"], 3000),
      runLocal("/usr/bin/pmset", ["-g", "therm"], 2500),
      runLocal("/usr/sbin/netstat", ["-I", "en1", "-b"], 2500),
      stream.pid ? runLocal("/bin/ps", ["-p", String(stream.pid), "-o", "pcpu=,rss="], 2000) : Promise.resolve({ ok: false, stdout: "" }),
    ]);
    wifi = parseAirportOutput(airportRes.stdout);
    const spdM = thermRes.stdout.match(/CPU_Speed_Limit\s*=\s*(\d+)/i);
    if (spdM) cpuSpeedLimit = parseInt(spdM[1], 10);
    if (psRes.ok && psRes.stdout.trim()) {
      const cols = psRes.stdout.trim().split(/\s+/);
      if (cols.length >= 2) {
        vlcCpuPct = parseFloat(cols[0]);
        vlcRssMb = Number((parseInt(cols[1], 10) / 1024).toFixed(1));
      }
    }
    const netLines = netRes.stdout.split(/\r?\n/).find((l) => /^en1\s+1500\s+<Link/i.test(l));
    if (netLines) {
      const parts = netLines.trim().split(/\s+/);
      if (parts.length >= 9) {
        netErrors = {
          iface: "en1",
          ierrs: parseInt(parts[5], 10) || 0,
          oerrs: parseInt(parts[8], 10) || 0,
        };
      }
    }
  } else if (stream.pid) {
    const psRes = await runLocal("ps", ["-p", String(stream.pid), "-o", "pcpu=,rss="], 2000);
    if (psRes.ok && psRes.stdout.trim()) {
      const cols = psRes.stdout.trim().split(/\s+/);
      if (cols.length >= 2) {
        vlcCpuPct = parseFloat(cols[0]);
        vlcRssMb = Number((parseInt(cols[1], 10) / 1024).toFixed(1));
      }
    }
  }

  return {
    platform: process.platform,
    cpuCount: os.cpus().length,
    load1: Number(os.loadavg()[0].toFixed(2)),
    freeMemMb: Math.round(os.freemem() / 1048576),
    totalMemMb: Math.round(os.totalmem() / 1048576),
    cpuSpeedLimit,
    wifi,
    netErrors,
    configuredBitrateKbps: stream.bitrate || 2200,
    vlcCpuPct,
    vlcRssMb,
    hls: inspectLiveHlsMetrics(stream),
    logWarnings: inspectVlcLogTail(),
  };
}

function parseSection(txt, name) {
  const re = new RegExp(`===${name}===\\r?\\n([\\s\\S]*?)(?=\\r?\\n===[A-Z0-9_]+===|$)`);
  const m = txt.match(re);
  return m ? m[1].trim() : "";
}

function buildTargetProbeCommand(target, { probeSpeed = false, lanIp, port, basePath }) {
  const speedCmd = probeSpeed
    ? `curl -o /dev/null -sS --max-time 6 -w 'bytes=%{size_download} speed=%{speed_download} connect=%{time_connect} ttfb=%{time_starttransfer} total=%{time_total}\\n' 'http://${lanIp}:${port}${basePath}/api/analyzer/payload?bytes=1048576' 2>/dev/null || true`
    : "echo SKIP";

  const kodiPy = [
    "import socket,json",
    "def r(m,p=None,i=1):",
    " s=socket.create_connection(('127.0.0.1',9090),2)",
    " req={'jsonrpc':'2.0','id':i,'method':m}",
    " if p is not None: req['params']=p",
    " s.sendall((json.dumps(req)+'\\n').encode())",
    " b=b''",
    " while True:",
    "  c=s.recv(16384)",
    "  if not c: break",
    "  b+=c",
    "  if b.rstrip().endswith(b'}'): break",
    " s.close()",
    " return json.loads(b.decode('utf-8','replace'))",
    "out={}",
    "try:",
    " act=r('Player.GetActivePlayers',None,1).get('result',[])",
    " if act:",
    "  out['player']=r('Player.GetProperties',{'playerid':act[0]['playerid'],'properties':['speed','time']},2).get('result')",
    " out['labels']=r('XBMC.GetInfoLabels',{'labels':['Player.CacheLevel','System.FPS','Player.Process(videodecoder)','Player.Process(videofps)','Player.Process(deintmethod)','System.CpuUsage']},3).get('result')",
    "except Exception as e: out['err']=str(e)",
    "print(json.dumps(out))",
  ].join("\n");
  const kodiB64 = Buffer.from(kodiPy, "utf8").toString("base64");

  return [
    "echo '===NET==='",
    `IFACE=$(ip -o route get ${lanIp} 2>/dev/null | sed -n 's/.*dev \\([^ ]*\\).*/\\1/p' | head -n 1)`,
    "IFACE=${IFACE:-eth0}",
    "echo \"iface=$IFACE\"",
    "ethtool \"$IFACE\" 2>/dev/null | grep -iE 'Speed:|Duplex:|Link detected:' || true",
    "iwconfig \"$IFACE\" 2>/dev/null | grep -iE 'Bit Rate|Link Quality|Signal level|ESSID' || true",
    "awk -v d=\"$IFACE:\" '$1==d {print \"rx_bytes=\"$2\" rx_errs=\"$4\" rx_drop=\"$5\" tx_bytes=\"$10\" tx_errs=\"$12\" tx_drop=\"$13}' /proc/net/dev 2>/dev/null || true",
    "echo '===SYS==='",
    "cat /proc/loadavg 2>/dev/null || true",
    "free -m 2>/dev/null | awk '/Mem:/ {print \"mem_avail_mb=\"$7\" mem_total_mb=\"$2}' || true",
    "vcgencmd measure_temp 2>/dev/null || awk '{printf \"temp=%.1fC\\n\", $1/1000}' /sys/class/thermal/thermal_zone0/temp 2>/dev/null || true",
    "vcgencmd get_throttled 2>/dev/null || true",
    "echo '===TCP==='",
    `ss -tin "dst ${lanIp}" 2>/dev/null | head -n 16 || true`,
    "echo '===KODI==='",
    target && target.kind === "kodi" ? `python3 -c "import base64;exec(base64.b64decode('${kodiB64}'))" 2>/dev/null || true` : "echo SKIP",
    "echo '===SPEED==='",
    speedCmd,
  ].join("\n");
}

async function collectTargetMetrics(target, { probeSpeed = false, lanIp, port, basePath }) {
  if (!target || !target.online) {
    return { targetId: target ? target.id : null, online: false };
  }

  if (target.kind === "android") {
    let mediaStatus = null;
    try {
      const br = await caster.httpNodeBridge(target._node, "GET", "/media/status", null, 3500);
      if (br.ok && br.data) mediaStatus = br.data;
    } catch {}
    let throughput = null;
    if (probeSpeed) {
      const cmd = `curl -o /dev/null -sS --max-time 5 -w 'bytes=%{size_download} speed=%{speed_download} connect=%{time_connect} ttfb=%{time_starttransfer} total=%{time_total}' 'http://${lanIp}:${port}${basePath}/api/analyzer/payload?bytes=1048576' 2>/dev/null || true`;
      const r = await caster.execOnNode(target._node, cmd, 8000).catch(() => null);
      if (r && r.stdout) throughput = parseCurlTiming(r.stdout);
    }
    return {
      targetId: target.id,
      label: target.label,
      kind: target.kind,
      online: true,
      lanIp: target.lanIp,
      mediaStatus,
      throughput,
    };
  }

  const cmd = buildTargetProbeCommand(target, { probeSpeed, lanIp, port, basePath });

  const res = await caster.execOnNode(target._node, cmd, 12000).catch((err) => ({ exitCode: 1, stderr: err.message, stdout: "" }));
  const out = String(res.stdout || "");
  const netTxt = parseSection(out, "NET");
  const sysTxt = parseSection(out, "SYS");
  const tcpTxt = parseSection(out, "TCP");
  const kodiTxt = parseSection(out, "KODI");
  const speedTxt = parseSection(out, "SPEED");

  const ifaceM = netTxt.match(/iface=(\S+)/);
  const linkSpeedM = netTxt.match(/Speed:\s*(\S+)|Bit Rate[=:]\s*([0-9.]+\s*\S+)/i);
  const duplexM = netTxt.match(/Duplex:\s*(\S+)/i);
  const sigM = netTxt.match(/Signal level[=:]\s*(-?\d+\s*dBm|\d+\/\d+)/i);
  const devM = netTxt.match(/rx_bytes=(\d+)\s+rx_errs=(\d+)\s+rx_drop=(\d+)\s+tx_bytes=(\d+)\s+tx_errs=(\d+)\s+tx_drop=(\d+)/);
  const tempM = sysTxt.match(/temp=([0-9.]+)/i);
  const throtM = sysTxt.match(/throttled=(0x[0-9a-f]+)/i);
  const memM = sysTxt.match(/mem_avail_mb=(\d+)\s+mem_total_mb=(\d+)/);
  const loadM = sysTxt.match(/^([0-9.]+)\s+[0-9.]+\s+[0-9.]+/m);
  const rttM = tcpTxt.match(/rtt:([0-9.]+)\/([0-9.]+)/);
  const delivM = tcpTxt.match(/delivery_rate\s+([0-9.]+[KMG]?bps)/i);

  let kodi = null;
  if (kodiTxt && kodiTxt !== "SKIP") {
    try {
      const kp = JSON.parse(kodiTxt.split(/\r?\n/).pop());
      const lbl = kp.labels || {};
      kodi = {
        cacheLevel: lbl["Player.CacheLevel"] !== undefined && lbl["Player.CacheLevel"] !== "" ? parseInt(lbl["Player.CacheLevel"], 10) : null,
        fps: lbl["System.FPS"] ? parseFloat(lbl["System.FPS"]) : null,
        videoDecoder: lbl["Player.Process(videodecoder)"] || null,
        videoFps: lbl["Player.Process(videofps)"] ? parseFloat(lbl["Player.Process(videofps)"]) : null,
        deintMethod: lbl["Player.Process(deintmethod)"] || null,
        cpuUsage: lbl["System.CpuUsage"] || null,
        playing: Boolean(kp.player),
        speed: kp.player ? kp.player.speed : null,
      };
    } catch {}
  }

  return {
    targetId: target.id,
    label: target.label,
    kind: target.kind,
    online: true,
    lanIp: target.lanIp,
    iface: ifaceM ? ifaceM[1] : null,
    linkSpeed: linkSpeedM ? (linkSpeedM[1] || linkSpeedM[2]) : null,
    duplex: duplexM ? duplexM[1] : null,
    wifiSignal: sigM ? sigM[1] : null,
    rxErrs: devM ? parseInt(devM[2], 10) : 0,
    rxDrop: devM ? parseInt(devM[3], 10) : 0,
    txErrs: devM ? parseInt(devM[5], 10) : 0,
    txDrop: devM ? parseInt(devM[6], 10) : 0,
    tempC: tempM ? parseFloat(tempM[1]) : null,
    throttled: throtM ? throtM[1] : null,
    load1: loadM ? parseFloat(loadM[1]) : null,
    freeMemMb: memM ? parseInt(memM[1], 10) : null,
    totalMemMb: memM ? parseInt(memM[2], 10) : null,
    tcpRttMs: rttM ? parseFloat(rttM[1]) : null,
    tcpJitterMs: rttM ? parseFloat(rttM[2]) : null,
    tcpDeliveryRate: delivM ? delivM[1] : null,
    kodi,
    throughput: speedTxt && speedTxt !== "SKIP" ? parseCurlTiming(speedTxt) : null,
  };
}

function parseCurlTiming(raw) {
  const m = String(raw || "").match(/bytes=(\d+)\s+speed=([0-9.]+)\s+connect=([0-9.]+)\s+ttfb=([0-9.]+)\s+total=([0-9.]+)/);
  if (!m) return null;
  const bytesPerSec = parseFloat(m[2]);
  return {
    bytes: parseInt(m[1], 10),
    throughputMbps: Number(((bytesPerSec * 8) / 1e6).toFixed(2)),
    connectMs: Number((parseFloat(m[3]) * 1000).toFixed(1)),
    ttfbMs: Number((parseFloat(m[4]) * 1000).toFixed(1)),
    totalMs: Number((parseFloat(m[5]) * 1000).toFixed(1)),
  };
}

function diagnoseMetrics({ source = {}, network = {}, targetStats = null }) {
  const issues = [];
  let score = 100;
  const addIssue = (severity, area, title, detail, fix) => {
    issues.push({ severity, area, title, detail, fix });
    score -= severity === "critical" ? 28 : 12;
  };

  if (source.wifi && typeof source.wifi.rssi === "number") {
    if (source.wifi.rssi < -80) {
      addIssue("critical", "mac-wifi", "Weak MacBook Wi-Fi signal", `RSSI ${source.wifi.rssi} dBm`, "Move MacBook closer to router or plug in Ethernet.");
    } else if (source.wifi.rssi < -70) {
      addIssue("warn", "mac-wifi", "Moderate MacBook Wi-Fi signal", `RSSI ${source.wifi.rssi} dBm`, "Lower Stream Quality to Smooth (1.5 Mbps) if buffering occurs.");
    }
    if (typeof source.wifi.snr === "number" && source.wifi.snr < 20) {
      addIssue("warn", "mac-wifi", "Noisy Wi-Fi channel", `SNR ${source.wifi.snr} dB (noise ${source.wifi.noise} dBm)`, "Switch Wi-Fi channel or use 5 GHz band.");
    }
  }

  if (network && !network.error) {
    if (typeof network.lossPct === "number" && network.lossPct > 0) {
      addIssue("critical", "network", "Packet loss on LAN path", `${network.lossPct}% packet loss to target`, "Check Wi-Fi interference or Ethernet cable.");
    }
    if (typeof network.jitterMs === "number") {
      if (network.jitterMs > 35) {
        addIssue("warn", "network", "High Wi-Fi latency jitter", `Jitter ${network.jitterMs} ms (max ${network.maxMs} ms)`, "Ensure Stream Quality is Balanced (2.2 Mbps) or Smooth (1.5 Mbps) so buffers absorb spikes.");
      } else if (network.jitterMs > 18) {
        score -= 4;
      }
    }
    if (typeof network.maxMs === "number" && network.maxMs > 120) {
      addIssue("warn", "network", "Latency spikes on LAN", `Max ping RTT ${network.maxMs} ms`, "Reduce concurrent LAN traffic or step down bitrate.");
    }
  }

  const hls = source.hls;
  const streamMbps = (hls && hls.streamBitrateMbps) || ((source.configuredBitrateKbps || 2200) / 1000);
  const tpMbps = targetStats && targetStats.throughput ? targetStats.throughput.throughputMbps : null;
  if (typeof tpMbps === "number" && streamMbps > 0) {
    if (tpMbps < streamMbps * 2.5) {
      addIssue("critical", "throughput", "Insufficient LAN throughput headroom", `Measured ${tpMbps} Mbps vs stream ${streamMbps} Mbps`, "Switch Stream Quality to Smooth (1.5 Mbps) or improve Wi-Fi link.");
    } else if (tpMbps < streamMbps * 4) {
      addIssue("warn", "throughput", "Tight LAN throughput margin", `Measured ${tpMbps} Mbps vs stream ${streamMbps} Mbps`, "Balanced (2.2 Mbps) or Smooth (1.5 Mbps) is recommended.");
    }
  }

  if (typeof source.cpuSpeedLimit === "number" && source.cpuSpeedLimit < 100) {
    addIssue("critical", "mac-cpu", "MacBook CPU thermally throttled", `CPU_Speed_Limit=${source.cpuSpeedLimit}%`, "Check lid airflow and ensure AC power.");
  }
  if (typeof source.vlcCpuPct === "number" && source.vlcCpuPct > 350) {
    addIssue("warn", "mac-cpu", "High MacBook VLC encoder CPU usage", `VLC CPU ${source.vlcCpuPct}%`, "Use Smooth (1.5 Mbps) or Balanced (2.2 Mbps).");
  }
  if (source.logWarnings && source.logWarnings.bufferDeadlocks > 0) {
    addIssue("warn", "mac-vlc", "VLC optical read/mux deadlock warnings", `${source.logWarnings.bufferDeadlocks} buffer deadlock warnings in tail`, "Restart stream to apply clean disc caching.");
  }
  if (hls) {
    if (hls.targetDurationCompliant === false) {
      addIssue("warn", "hls", "HLS segment exceeds TARGETDURATION", `Max segment ${hls.maxSegSec}s > TARGETDURATION ${hls.targetDuration}s`, "Restart stream so updated keyframe-aligned settings apply.");
    }
    if (typeof hls.newestSegAgeMs === "number" && hls.newestSegAgeMs > 12000) {
      addIssue("critical", "hls", "HLS segment output stalled", `Newest segment is ${Math.round(hls.newestSegAgeMs / 1000)}s old`, "Click Restart to reset VLC stream.");
    }
  }

  if (targetStats && targetStats.online) {
    if (targetStats.throttled && targetStats.throttled !== "0x0") {
      addIssue("critical", "target-power", "Target Pi voltage/thermal throttle active", `vcgencmd get_throttled=${targetStats.throttled}`, "Use an official Pi power supply and check cooling.");
    }
    if (typeof targetStats.tempC === "number" && targetStats.tempC > 75) {
      addIssue("warn", "target-thermal", "Target CPU temperature elevated", `${targetStats.tempC}°C`, "Ensure airflow/heatsink on Raspberry Pi.");
    }
    if ((targetStats.rxErrs || 0) > 0 || (targetStats.rxDrop || 0) > 0) {
      addIssue("warn", "target-net", "Target NIC RX drops/errors", `rx_errs=${targetStats.rxErrs}, rx_drop=${targetStats.rxDrop}`, "Inspect cable/switch port.");
    }
    if (targetStats.kodi && targetStats.kodi.playing) {
      if (typeof targetStats.kodi.cacheLevel === "number") {
        if (targetStats.kodi.cacheLevel < 5) {
          addIssue("critical", "kodi-buffer", "Kodi playback buffer nearly empty", `CacheLevel=${targetStats.kodi.cacheLevel}%`, "Switch Stream Quality to Smooth (1.5 Mbps) or check Wi-Fi interference.");
        } else if (targetStats.kodi.cacheLevel < 15) {
          addIssue("warn", "kodi-buffer", "Low Kodi read-ahead buffer", `CacheLevel=${targetStats.kodi.cacheLevel}%`, "Lower bitrate to Smooth (1.5 Mbps) or wait for buffer refill.");
        }
      }
      if (/pi3/i.test(targetStats.targetId || "") && targetStats.kodi.videoDecoder && !/mmal|omx/i.test(targetStats.kodi.videoDecoder)) {
        addIssue("warn", "kodi-decode", "Pi 3B using software video decoder", `Decoder=${targetStats.kodi.videoDecoder}`, "Keep H.264 stream so MMAL hardware decode is active.");
      }
    }
  }

  score = Math.max(0, Math.min(100, score));
  const hasCritical = issues.some((i) => i.severity === "critical");
  const hasWarn = issues.some((i) => i.severity === "warn");
  const grade = hasCritical || score < 55 ? "critical" : hasWarn || score < 85 ? "warn" : "good";
  const summary =
    grade === "good"
      ? "Link & transcode pipeline look healthy with strong bandwidth headroom."
      : issues[0]
        ? `${issues[0].title}: ${issues[0].detail}`
        : "Minor performance variance detected.";

  return { grade, score, summary, issues };
}

async function runAnalysis({ targetId = null, probeSpeed = false, lanIp, port, basePath }) {
  const targets = await caster.getTargets().catch(() => []);
  const activeCast = caster.getActiveCast();
  const resolvedId = targetId || (activeCast && activeCast.targetId) || "media-box-1";
  const targetObj = targets.find((t) => t.id === resolvedId) || targets.find((t) => t.online && t.group === "tv") || null;

  const [source, pingRes, targetStats] = await Promise.all([
    collectSourceMetrics(),
    targetObj && targetObj.lanIp ? measurePing(targetObj.lanIp, 5) : Promise.resolve(null),
    targetObj ? collectTargetMetrics(targetObj, { probeSpeed, lanIp, port, basePath }) : Promise.resolve(null),
  ]);

  const diagnosis = diagnoseMetrics({ source, network: pingRes, targetStats });
  const key = (targetObj && targetObj.id) || "default";
  const hist = historyByTarget.get(key) || [];
  const sample = {
    ts: Date.now(),
    rttMs: pingRes && typeof pingRes.avgMs === "number" ? pingRes.avgMs : null,
    jitterMs: pingRes && typeof pingRes.jitterMs === "number" ? pingRes.jitterMs : null,
    streamMbps: source.hls ? source.hls.streamBitrateMbps : null,
    throughputMbps: targetStats && targetStats.throughput ? targetStats.throughput.throughputMbps : null,
    cacheLevel: targetStats && targetStats.kodi ? targetStats.kodi.cacheLevel : null,
    score: diagnosis.score,
  };
  hist.push(sample);
  while (hist.length > HISTORY_LIMIT) hist.shift();
  historyByTarget.set(key, hist);

  return {
    ok: true,
    measuredAt: new Date().toISOString(),
    targetId: key,
    source,
    network: pingRes,
    target: targetStats,
    diagnosis,
    history: hist.slice(),
  };
}

module.exports = {
  parseAirportOutput,
  parsePingOutput,
  diagnoseMetrics,
  inspectLiveHlsMetrics,
  buildTargetProbeCommand,
  runAnalysis,
};
