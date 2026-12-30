// Snow Alert: a free heavy-snow early warning for iPhone.
// Paste into the free Scriptable app, then run it daily from a Shortcuts automation.

// ---- Settings -------------------------------------------------------------
const INCHES = 4;       // alert when one storm is forecast to bring at least this much
const DAYS_AHEAD = 7;   // how far ahead to look (1-15; beyond 5 or so is guesswork)
const LATITUDE = null;  // leave both null to use the phone's location,
const LONGITUDE = null; // or fill in both, e.g. 42.36 and -71.06
// ---------------------------------------------------------------------------

const HOUR = 3600000;
const DRY_GAP_HOURS = 12;  // this many snow-free hours means the storm is over
const TRACE = 0.01;        // inches per hour; anything less counts as no snow

// Groups hourly snowfall [{ t, inches }] into storms [{ start, inches }]
function findStorms(hours) {
  const storms = [];
  let storm = null, last = 0;
  for (const { t, inches } of hours) {
    if (inches < TRACE) continue;
    if (!storm || t - last > DRY_GAP_HOURS * HOUR) storms.push(storm = { start: t, inches: 0 });
    storm.inches += inches;
    last = t;
  }
  for (const s of storms) s.inches = Math.round(s.inches * 10) / 10;
  return storms;
}

// Times are shown in the phone's own time zone: "Tue Jan 5, 2 PM (in 4 days)"
function describeTime(t, now) {
  const d = new Date(t), today = new Date(now);
  const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getDay()];
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getMonth()];
  const h = d.getHours();
  const midnight = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const n = Math.round((midnight(d) - midnight(today)) / (24 * HOUR));
  const when = n <= 0 ? "today" : n === 1 ? "tomorrow" : `in ${n} days`;
  return `${day} ${month} ${d.getDate()}, ${h % 12 || 12} ${h < 12 ? "AM" : "PM"} (${when})`;
}

async function getPlace() {
  if (LATITUDE !== null && LONGITUDE !== null) return { lat: LATITUDE, lon: LONGITUDE };
  const fm = FileManager.local();
  const saved = fm.joinPath(fm.documentsDirectory(), "snow-alert-place.json");
  try {
    Location.setAccuracyToKilometer();
    const here = await Location.current();
    const place = { lat: +here.latitude.toFixed(2), lon: +here.longitude.toFixed(2) };
    fm.writeString(saved, JSON.stringify(place));
    return place;
  } catch (e) {
    // Location can be unavailable while the phone is locked: use the last known place.
    if (fm.fileExists(saved)) return JSON.parse(fm.readString(saved));
    throw new Error("No location. Open Scriptable, run Snow Alert once and allow location.");
  }
}

async function getJSON(url) {
  const req = new Request(url);
  req.headers = { "User-Agent": "snow-alert-script" };
  req.timeoutInterval = 30;
  return req.loadJSON();
}

// National Weather Service: the official US forecast. Some offices only publish the first few days.
async function fromNWS({ lat, lon }) {
  const point = await getJSON(`https://api.weather.gov/points/${lat},${lon}`);
  if (!point.properties) throw new Error(point.detail || "no forecast for this place");
  const grid = await getJSON(point.properties.forecastGridData);
  if (!grid.properties) throw new Error(grid.detail || "no forecast data");
  const { uom, values } = grid.properties.snowfallAmount;
  if (!values.length) throw new Error("no snowfall forecast");
  if (uom !== "wmoUnit:mm") throw new Error(`unexpected unit ${uom}`);
  const hours = [];
  for (const { validTime, value } of values) {
    const [start, length] = validTime.split("/");
    const [, days, hrs] = length.match(/^P(?:(\d+)D)?(?:T(\d+)H)?$/);
    const n = (+days || 0) * 24 + (+hrs || 0);
    for (let i = 0; i < n; i++) hours.push({ t: Date.parse(start) + i * HOUR, inches: (value || 0) / 25.4 / n });
  }
  return hours;
}

// Open-Meteo: worldwide, and reaches further ahead than some NWS offices.
async function fromOpenMeteo({ lat, lon }) {
  const data = await getJSON("https://api.open-meteo.com/v1/forecast" +
    `?latitude=${lat}&longitude=${lon}&hourly=snowfall&timeformat=unixtime&forecast_days=${DAYS_AHEAD + 1}`);
  if (!data.hourly) throw new Error(data.reason || "no forecast data");
  if (data.hourly_units.snowfall !== "cm") throw new Error(`unexpected unit ${data.hourly_units.snowfall}`);
  // Each amount is for the hour that ends at its timestamp.
  return data.hourly.time.map((t, i) => ({ t: t * 1000 - HOUR, inches: (data.hourly.snowfall[i] || 0) / 2.54 }));
}

// Uses NWS for as far as it reaches, then Open-Meteo. Either one alone is enough.
async function getStorms(place, now) {
  const problems = [];
  const attempt = (name, p) => p.catch(e => { problems.push(`${name}: ${e.message || e}`); return []; });
  const [nws, meteo] = await Promise.all([
    attempt("Weather Service", fromNWS(place)), attempt("Open-Meteo", fromOpenMeteo(place))]);
  if (!nws.length && !meteo.length) throw new Error(problems.join("; "));
  const nwsEnd = nws.length ? nws[nws.length - 1].t : -Infinity;
  const hours = nws.concat(meteo.filter(h => h.t > nwsEnd))
    .filter(h => h.t > now - HOUR && h.t < now + DAYS_AHEAD * 24 * HOUR);
  // A stale forecast can end before now. Don't mistake that for "no snow".
  if (!hours.length) throw new Error("The forecast is out of date.");
  const reach = Math.min(DAYS_AHEAD, Math.ceil((hours[hours.length - 1].t + HOUR - now) / (24 * HOUR)));
  return { storms: findStorms(hours), reach };
}

async function notify(title, body) {
  const n = new Notification();
  n.title = title;
  n.body = body;
  n.sound = "default";
  await n.schedule();
}

async function main() {
  try {
    const now = Date.now();
    const { storms, reach } = await getStorms(await getPlace(), now);
    const heavy = storms.filter(s => s.inches >= INCHES);

    if (heavy.length) {
      await notify("❄️ Heavy snow coming", heavy.map(s =>
        `About ${Math.round(s.inches)} in. starting ${describeTime(s.start, now)}.`).join("\n"));
    } else if (config.runsInApp) {
      // Only when you tap Run yourself, so you can see it works. Scheduled runs stay quiet.
      const most = Math.max(0, ...storms.map(s => s.inches));
      await notify("Snow Alert is working",
        `No storm of ${INCHES}+ in. in the next ${reach} days. Biggest: ${most.toFixed(1)} in.`);
    }
  } catch (e) {
    await notify("Snow Alert couldn't check", String(e.message || e));
  }
  Script.complete();
}

await main();
