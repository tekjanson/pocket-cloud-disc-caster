"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const vm = require("vm");

const TMP_MEDIA_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "disc-caster-test-"));
process.env.MEDIA_ROOT = TMP_MEDIA_ROOT;
process.env.DISABLE_MQTT = "1";
process.env.POCKET_CLOUD_SITE_CONFIG = "none";

const disc = require("../lib/disc");
const caster = require("../lib/caster");
const analyzer = require("../lib/analyzer");
const { createAppServer } = require("../server");

function runUnitTests() {
  const emptyDrutil = ` Vendor   Product           Rev \n GENERIC  DVD RW DRIVE-100  1.00\n\n           Type: No Media Inserted\n`;
  const p0 = disc.parseDrutilStatus(emptyDrutil);
  assert.strictEqual(p0.present, false);
  assert.strictEqual(p0.device, null);

  const dvdDrutil = ` Vendor   Product           Rev \n GENERIC  DVD RW DRIVE-100  1.00\n\n           Type: DVD-ROM              Name: /dev/disk1\n       Sessions: 1                  Tracks: 1\n     Space Used:  619:34:17         blocks:  2788067 /   5.71GB /   5.32GiB\n`;
  const p1 = disc.parseDrutilStatus(dvdDrutil);
  assert.strictEqual(p1.present, true);
  assert.strictEqual(p1.type, "DVD-ROM");
  assert.strictEqual(p1.device, "/dev/disk1");
  assert.strictEqual(p1.rawDevice, "/dev/rdisk1");

  const sampleLsdvd = [
    "Disc Title: unknown",
    "Title: 01, Length: 00:00:00.533 Chapters: 01, Cells: 01, Audio streams: 01, Subpictures: 00",
    "\tAudio: 1, Language: en - English, Format: ac3, Frequency: 48000, Quantization: drc, Channels: 2, AP: 0",
    "Title: 11, Length: 01:08:46.000 Chapters: 17, Cells: 18, Audio streams: 03, Subpictures: 03",
    "\tAudio: 1, Language: en - English, Format: ac3, Frequency: 48000, Quantization: drc, Channels: 6, AP: 0",
    "\tAudio: 2, Language: es - Espanol, Format: ac3, Frequency: 48000, Quantization: drc, Channels: 6, AP: 0",
    "Longest track: 11",
  ].join("\n");
  const lsd = disc.parseLsdvdOutput(sampleLsdvd);
  assert.strictEqual(lsd.longestTrack, 11);
  assert.strictEqual(lsd.titles.length, 2);
  assert.strictEqual(lsd.titles[1].audio.length, 2);
  assert.strictEqual(lsd.titles[1].audio[1].lang, "es");

  assert.strictEqual(disc.formatDiscLabel("THE_LAND_BEFORE_TIME"), "The Land Before Time");
  assert.strictEqual(disc.formatDiscLabel("unknown"), null);
  assert.ok(disc.resolveBin("sh"));

  const bannerStdout = [
    "",
    "SSH is enabled and the default password for the 'pi' user has not been changed.",
    "Wi-Fi is currently blocked by rfkill.",
    "",
    '__KODI_JSON__[{"id":1,"jsonrpc":"2.0","result":[{"playerid":1,"type":"video"}]}]',
  ].join("\n");
  const parsedBatch = caster.extractMarkedJson(bannerStdout, "__KODI_JSON__");
  assert.strictEqual(Array.isArray(parsedBatch), true);
  assert.strictEqual(parsedBatch[0].result[0].playerid, 1);

  const vlcBanner = "NOTICE: crostini banner\n__VLC_JSON__" + JSON.stringify({ state: "playing", time: 12, volume: 256 });
  const parsedVlc = caster.extractMarkedJson(vlcBanner, "__VLC_JSON__");
  assert.strictEqual(parsedVlc.state, "playing");
  assert.strictEqual(parsedVlc.time, 12);

  // Target classification across all cluster device types (and excluding headless server)
  const sampleNodes = [
    { nodeId: "media-box-1", platform: "linux", online: true, capabilities: ["kodi", "tv", "hdmi"], roles: ["tv", "media"] },
    { nodeId: "media-box-2", platform: "linux", online: true, capabilities: ["kodi", "tv", "hdmi"], roles: ["tv", "media"] },
    { nodeId: "game-host-1", platform: "linux", online: true, capabilities: ["kodi", "retropie"], roles: ["media", "server"] },
    { nodeId: "workstation-1", platform: "linux", online: true, capabilities: ["systemd"], roles: ["workstation"] },
    { nodeId: "mac-host-1", platform: "macos", online: true, capabilities: ["macos", "cd-dvd"], roles: ["workstation"] },
    { nodeId: "tablet-1", platform: "linux", online: true, capabilities: ["crostini"], roles: ["workstation"] },
    { nodeId: "node-android-1", platform: "android", model: "Android Phone", online: true, capabilities: ["bridge"], roles: ["worker"] },
    { nodeId: "server-1", platform: "linux", online: true, capabilities: ["docker", "gpu"], roles: ["server", "docker", "worker"] },
  ];
  const classified = sampleNodes.map(caster.classifyNodeTarget).filter(Boolean);
  assert.strictEqual(classified.length, 7);
  assert.strictEqual(classified.find((t) => t.id === "media-box-1").playerStreamKind, "hls");
  assert.strictEqual(classified.find((t) => t.id === "media-box-2").playerStreamKind, "hls");
  assert.strictEqual(classified.find((t) => t.id === "media-box-2").label, "media-box-2 (Kodi TV)");
  assert.strictEqual(classified.find((t) => t.id === "game-host-1").playerStreamKind, "hls");
  assert.strictEqual(classified.find((t) => t.id === "workstation-1").playerStreamKind, "ts");
  assert.strictEqual(classified.find((t) => t.id === "mac-host-1").playerStreamKind, "ts");
  assert.strictEqual(classified.find((t) => t.id === "tablet-1").playerStreamKind, "hls");
  assert.strictEqual(classified.find((t) => t.id === "node-android-1").playerStreamKind, "hls");
  assert.strictEqual(classified.find((t) => t.id === "server-1"), undefined);

  const tmpHls = fs.mkdtempSync(path.join(os.tmpdir(), "disc-caster-hls-"));
  try {
    fs.writeFileSync(path.join(tmpHls, "seg-00000001.ts"), Buffer.alloc(940, 0x47));
    fs.writeFileSync(path.join(tmpHls, "seg-00000002.ts"), Buffer.alloc(16384, 0x47));
    fs.writeFileSync(path.join(tmpHls, "seg-00000003.ts"), Buffer.alloc(16384, 0x47));
    const sampleM3u8 = [
      "#EXTM3U",
      "#EXT-X-VERSION:3",
      "#EXT-X-TARGETDURATION:2",
      "#EXT-X-MEDIA-SEQUENCE:1",
      "#EXTINF:0.03,",
      "seg-00000001.ts",
      "#EXTINF:2.47,",
      "seg-00000002.ts",
      "#EXTINF:2.48,",
      "seg-00000003.ts",
    ].join("\n");
    const filtered = disc.filterValidHlsPlaylist(sampleM3u8, tmpHls);
    assert.strictEqual(filtered.validCount, 2);
    assert.strictEqual(filtered.droppedCount, 1);
    assert.ok(filtered.text.includes("#EXT-X-TARGETDURATION:3"));
    assert.strictEqual((filtered.text.match(/#EXT-X-TARGETDURATION:/g) || []).length, 1);
    assert.ok(filtered.text.includes("#EXT-X-MEDIA-SEQUENCE:2"));
    assert.ok(!filtered.text.includes("seg-00000001.ts"));
    assert.ok(filtered.text.includes("seg-00000002.ts"));
    assert.strictEqual(filtered.targetDuration, 3);
  } finally {
    fs.rmSync(tmpHls, { recursive: true, force: true });
  }

  const casterSrc = fs.readFileSync(path.join(__dirname, "../lib/caster.js"), "utf8");
  assert.ok(!casterSrc.includes("pkill -f"), "caster.js must not use self-matching pkill -f in remote scripts");

  const ap = analyzer.parseAirportOutput(
    "     agrCtlRSSI: -32\n    agrCtlNoise: -85\n          state: running\n     lastTxRate: 300\n        maxRate: 300\n           BSSID: 2:aa:bb:cc:dd:ee\n           SSID: HomeNet\n        channel: 149,1\n"
  );
  assert.strictEqual(ap.rssi, -32);
  assert.strictEqual(ap.noise, -85);
  assert.strictEqual(ap.snr, 53);
  assert.strictEqual(ap.txRateMbps, 300);
  assert.strictEqual(ap.ssid, "HomeNet");

  const pgMac = analyzer.parsePingOutput(
    "10 packets transmitted, 10 packets received, 0.0% packet loss\nround-trip min/avg/max/stddev = 9.889/26.558/72.866/19.719 ms\n"
  );
  assert.strictEqual(pgMac.lossPct, 0);
  assert.strictEqual(pgMac.avgMs, 26.558);
  assert.strictEqual(pgMac.jitterMs, 19.719);

  const pgLinux = analyzer.parsePingOutput(
    "5 packets transmitted, 5 received, 0% packet loss, time 804ms\nrtt min/avg/max/mdev = 10.100/15.200/22.400/4.100 ms\n"
  );
  assert.strictEqual(pgLinux.lossPct, 0);
  assert.strictEqual(pgLinux.maxMs, 22.4);
  assert.strictEqual(pgLinux.jitterMs, 4.1);

  const diagGood = analyzer.diagnoseMetrics({
    source: { wifi: { rssi: -40, noise: -85, snr: 45 }, cpuSpeedLimit: 100, configuredBitrateKbps: 2200, hls: { streamBitrateMbps: 2.3, maxSegSec: 4.05, targetDuration: 4, targetDurationCompliant: true, newestSegAgeMs: 1200 }, logWarnings: { bufferDeadlocks: 0 } },
    network: { lossPct: 0, avgMs: 12, maxMs: 22, jitterMs: 4 },
    targetStats: { online: true, targetId: "media-box-1", throttled: "0x0", tempC: 55, rxErrs: 0, rxDrop: 0, throughput: { throughputMbps: 35 }, kodi: { playing: true, cacheLevel: 98, videoDecoder: "mmal-h264" } },
  });
  assert.strictEqual(diagGood.grade, "good");
  assert.ok(diagGood.score >= 90);

  const diagBad = analyzer.diagnoseMetrics({
    source: { wifi: { rssi: -83, noise: -70, snr: 13 }, cpuSpeedLimit: 80, configuredBitrateKbps: 3500, hls: { streamBitrateMbps: 3.6, maxSegSec: 5.5, targetDuration: 2, targetDurationCompliant: false, newestSegAgeMs: 15000 }, logWarnings: { bufferDeadlocks: 2 } },
    network: { lossPct: 5, avgMs: 60, maxMs: 180, jitterMs: 42 },
    targetStats: { online: true, targetId: "media-box-1", throttled: "0x50005", tempC: 80, rxErrs: 1, rxDrop: 2, throughput: { throughputMbps: 4.5 }, kodi: { playing: true, cacheLevel: 8, videoDecoder: "ff-h264" } },
  });
  assert.strictEqual(diagBad.grade, "critical");
  assert.ok(diagBad.issues.length >= 6);

  const probeCmd = analyzer.buildTargetProbeCommand(
    { id: "media-box-1", kind: "kodi" },
    { probeSpeed: true, lanIp: "192.0.2.52", port: 8095, basePath: "/disc-caster" }
  );
  const syntaxRes = require("child_process").spawnSync("bash", ["-n"], {
    input: probeCmd,
    encoding: "utf8",
  });
  assert.strictEqual(syntaxRes.status, 0, `Target probe bash syntax failed: ${syntaxRes.stderr}`);
  assert.ok(!probeCmd.includes("\\x27"));

  // Deterministic disc identity independent of /dev/diskN assignment
  const idA = disc.computeDiscIdentity({
    present: true,
    kind: "dvd",
    device: "/dev/disk2",
    volumeName: "THE_LAND_BEFORE_TIME",
    label: "The Land Before Time",
    spaceUsedText: "5.32GiB",
    selectedTitle: 11,
    titles: [{ number: 11, length: "01:08:46.000", chapters: 17 }],
  });
  const idB = disc.computeDiscIdentity({
    present: true,
    kind: "dvd",
    device: "/dev/disk9",
    volumeName: "THE_LAND_BEFORE_TIME",
    label: "The Land Before Time",
    spaceUsedText: "5.32GiB",
    selectedTitle: 11,
    titles: [{ number: 11, length: "01:08:46.000", chapters: 17 }],
  });
  assert.strictEqual(idA.containerId, idB.containerId);
  assert.strictEqual(idA.mediaId, idB.mediaId);
  assert.strictEqual(idA.durationSec, 4126);
}

function httpGet(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({ hostname: "127.0.0.1", port, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
  });
}

async function runHttpTests() {
  const progressFile = path.join(TMP_MEDIA_ROOT, "disc-progress.json");
  const srv = createAppServer({ disableMqtt: true, disableDiscWatcher: true, progressStorePath: progressFile });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address();
  const sampleFile = path.join(disc.MEDIA_ROOT, "CD", "test-verify.mp3");

  try {
    const h = await httpGet(port, "/disc-caster/api/health");
    assert.strictEqual(h.status, 200);
    const hj = JSON.parse(h.body.toString("utf8"));
    assert.strictEqual(hj.ok, true);
    assert.strictEqual(hj.app, "disc-caster");

    const ui = await httpGet(port, "/disc-caster/");
    assert.strictEqual(ui.status, 200);
    const uiHtml = ui.body.toString("utf8");
    assert.ok(uiHtml.includes("Disc Caster"));
    assert.ok(!uiHtml.includes("__BASE_PATH__"));
    assert.ok(uiHtml.includes("./shared-ui/tokens.css"));
    assert.ok(uiHtml.includes("./styles.css"));
    assert.ok(uiHtml.includes("./app.js"));

    const appJs = await httpGet(port, "/disc-caster/app.js");
    assert.strictEqual(appJs.status, 200);
    new vm.Script(appJs.body.toString("utf8"), { filename: "disc-caster/public/app.js" });

    const appCss = await httpGet(port, "/disc-caster/styles.css");
    assert.strictEqual(appCss.status, 200);

    const sharedTok = await httpGet(port, "/disc-caster/shared-ui/tokens.css");
    assert.strictEqual(sharedTok.status, 200);

    const plr = await httpGet(port, "/disc-caster/player");
    assert.strictEqual(plr.status, 200);
    const plrHtml = plr.body.toString("utf8");
    assert.ok(plrHtml.includes("Disc Caster Receiver"));
    assert.ok(!plrHtml.includes("__BASE_PATH__"));
    const plrScripts = [...plrHtml.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
    assert.ok(plrScripts.length >= 1);
    plrScripts.forEach((s, idx) => new vm.Script(s, { filename: `player.html#${idx}` }));

    const vnd = await httpGet(port, "/disc-caster/vendor/hls.min.js");
    assert.strictEqual(vnd.status, 200);
    assert.ok(vnd.body.length > 50000);

    const hlsMiss = await httpGet(port, "/disc-caster/hls/stream.m3u8");
    assert.strictEqual(hlsMiss.status, 404);

    const hlsTrav = await httpGet(port, "/disc-caster/hls/..%2F..%2Fetc%2Fpasswd");
    assert.ok(hlsTrav.status === 403 || hlsTrav.status === 404);

    const m3u = await httpGet(port, "/disc-caster/playlist.m3u");
    assert.strictEqual(m3u.status, 200);
    assert.ok(m3u.body.toString("utf8").startsWith("#EXTM3U"));

    fs.mkdirSync(path.dirname(sampleFile), { recursive: true });
    fs.writeFileSync(sampleFile, Buffer.from("0123456789abcdef"));
    const rng = await httpGet(port, "/disc-caster/media/CD/test-verify.mp3", { Range: "bytes=2-5" });
    assert.strictEqual(rng.status, 206);
    assert.strictEqual(rng.body.toString("utf8"), "2345");

    const pay = await httpGet(port, "/disc-caster/api/analyzer/payload?bytes=65536");
    assert.strictEqual(pay.status, 200);
    assert.strictEqual(pay.body.length, 65536);

    const an = await httpGet(port, "/disc-caster/api/analyzer");
    assert.strictEqual(an.status, 200);
    const aj = JSON.parse(an.body.toString("utf8"));
    assert.strictEqual(aj.ok, true);
    assert.ok(aj.source && aj.diagnosis && Array.isArray(aj.history));

    const sessRes = await httpGet(port, "/disc-caster/api/media/sessions");
    assert.strictEqual(sessRes.status, 200);
    assert.strictEqual(JSON.parse(sessRes.body.toString("utf8")).ok, true);

    const progRes = await httpGet(port, "/disc-caster/api/media/progress");
    assert.strictEqual(progRes.status, 200);
    assert.ok(Array.isArray(JSON.parse(progRes.body.toString("utf8")).recent));

    const sseBody = await new Promise((resolve, reject) => {
      const req = http.get({ hostname: "127.0.0.1", port, path: "/disc-caster/api/events" }, (res) => {
        let txt = "";
        res.on("data", (c) => {
          txt += c.toString("utf8");
          if (txt.includes("event: hello")) {
            req.destroy();
            resolve(txt);
          }
        });
      });
      req.on("error", reject);
    });
    assert.ok(sseBody.includes("event: hello"));
  } finally {
    fs.rmSync(TMP_MEDIA_ROOT, { recursive: true, force: true });
    await new Promise((resolve) => srv.close(resolve));
  }
}

runUnitTests();
runHttpTests()
  .then(() => {
    console.log("disc-caster tests PASSED");
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
