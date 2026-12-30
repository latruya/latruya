// Runs SnowAlert.js with stand-ins for Scriptable's built-ins: node snow-alert/test.mjs [--live lat lon]
process.env.TZ ||= "America/New_York";
import { readFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert";
const src = readFileSync(new URL("./SnowAlert.js", import.meta.url), "utf8");
const AsyncFunction = (async () => {}).constructor;
const HOUR = 3600000;

async function run({ nws, meteo, inApp = false, loc = { latitude: 42.3601, longitude: -71.0589 }, files = {}, live = false }) {
  const sent = [], urls = [];
  class Request {
    constructor(u) { this.url = u; urls.push(u); }
    async loadJSON() {
      if (live) return JSON.parse((await promisify(execFile)("curl", ["-sS", "-m", "20", "-A", "snow-alert-script", this.url], { maxBuffer: 1e8 })).stdout);
      if (this.url.includes("/points/")) return nws ? { properties: { forecastGridData: "https://api.weather.gov/grid" } } : { detail: "not found" };
      const r = this.url.endsWith("/grid") ? nws : meteo;
      if (!r) throw new Error("offline");
      return r;
    }
  }
  class Notification { async schedule() { sent.push({ title: this.title, body: this.body }); } }
  const Location = { setAccuracyToKilometer() {}, async current() { if (!loc) throw new Error("denied"); return loc; } };
  const FileManager = { local: () => ({ documentsDirectory: () => "/d", joinPath: (a, b) => a + "/" + b,
    writeString: (p, s) => { files[p] = s; }, readString: p => files[p], fileExists: p => p in files }) };
  let completed = 0;
  await new AsyncFunction("Request", "Notification", "Location", "FileManager", "Script", "config", src)(
    Request, Notification, Location, FileManager, { complete: () => completed++ }, { runsInApp: inApp });
  assert.equal(completed, 1);
  return { sent, urls, body: sent[0]?.body, title: sent[0]?.title };
}

if (process.argv[2] === "--live") {
  const [latitude, longitude] = process.argv.slice(3).map(Number);
  const { title, body } = await run({ live: true, inApp: true, loc: { latitude, longitude } });
  console.log(`${latitude},${longitude}: ${title} | ${body}`);
  process.exit();
}

// Now is Fri Jan 1 2027, 7:20 AM Eastern. Hour 0 in the helpers is 7 AM Eastern.
const base = Date.parse("2027-01-01T12:00:00Z");
Date.now = () => base + 20 * 60000;
const iso = h => new Date(base + h * HOUR).toISOString().slice(0, 19) + "+00:00";
// periods: [startHour, isoDuration, inches]
const NWS = (...p) => ({ properties: { snowfallAmount: { uom: "wmoUnit:mm", values: p.map(([h, d, i]) => ({ validTime: `${iso(h)}/${d}`, value: i * 25.4 })) } } });
// snowfall during hours [from, from + n), stamped at the end of each hour as Open-Meteo does
const METEO = (...spans) => {
  const amount = h => spans.reduce((a, [from, n, each]) => a + (h >= from && h < from + n ? each * 2.54 : 0), 0);
  const hs = [...Array(192)].map((_, i) => i - 8);
  return { hourly_units: { snowfall: "cm" }, hourly: { time: hs.map(h => (base + (h + 1) * HOUR) / 1000), snowfall: hs.map(amount) } };
};

let r = await run({ nws: NWS([0, "P4DT6H", 0], [102, "PT6H", 3], [108, "PT6H", 3]), meteo: METEO() });
assert.deepEqual(r.sent, [{ title: "❄️ Heavy snow coming", body: "About 6 in. starting Tue Jan 5, 1 PM (in 4 days)." }]);
r = await run({ nws: NWS([0, "P2D", 0]), meteo: METEO([10, 10, 1], [100, 10, 0.5]) }); // NWS wins where it reaches
assert.equal(r.body, "About 5 in. starting Tue Jan 5, 11 AM (in 4 days).");
r = await run({ nws: NWS([0, "P1D", 0], [24, "PT6H", 2]), meteo: METEO([30, 4, 0.5]) }); // storm across the join
assert.equal(r.body, "About 4 in. starting Sat Jan 2, 7 AM (tomorrow).");
r = await run({ meteo: METEO([13, 10, 0.4]) });                         // outside the US: Open-Meteo only
assert.equal(r.body, "About 4 in. starting Fri Jan 1, 8 PM (today).");
r = await run({ nws: NWS([0, "PT6H", 5], [6, "P5D", 0]) });              // Open-Meteo down: NWS only
assert.equal(r.body, "About 5 in. starting Fri Jan 1, 7 AM (today).");
r = await run({ meteo: METEO([20, 5, 0.5], [60, 5, 0.5]) });             // two small storms stay separate
assert.equal(r.sent.length, 0);
r = await run({ meteo: METEO([20, 5, 0.5], [30, 5, 0.5]) });             // short lull: one storm
assert.match(r.body, /About 5 in/);
r = await run({ nws: NWS([-6, "PT12H", 6], [6, "P5D", 0]) });            // mid-storm: only the 3 in. left count
assert.equal(r.sent.length, 0);
r = await run({ meteo: METEO([-5, 5, 2]) });                            // already over
assert.equal(r.sent.length, 0);
r = await run({ nws: NWS([0, "P2D", 0]), inApp: true });                 // manual run says how far it could see
assert.deepEqual(r.sent, [{ title: "Snow Alert is working", body: "No storm of 4+ in. in the next 2 days. Biggest: 0.0 in." }]);
r = await run({ nws: NWS([-60, "P2D", 0]) });                            // stale forecast is not "no snow"
assert.equal(r.title, "Snow Alert couldn't check");
r = await run({});                                                       // never fails silently
assert.equal(r.title, "Snow Alert couldn't check");
r = await run({ meteo: METEO(), loc: null });
assert.match(r.body, /No location/);
r = await run({ meteo: METEO(), loc: null, files: { "/d/snow-alert-place.json": '{"lat":44.1,"lon":-72.5}' } });
assert.ok(r.urls.some(u => u.endsWith("/points/44.1,-72.5")));           // locked phone: saved place
console.log("all passed");
