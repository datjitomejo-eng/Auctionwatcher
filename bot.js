// Auction watcher: pings a Discord channel when a watched item is listed
// on the Demand.gg Anime Pixel Legends auction house.
// Run: node bot.js   (needs Node 18+; with a botToken for /track, run `npm install` once)

const fs = require("fs");
const path = require("path");

const DIR = __dirname;
const CONFIG_FILE = path.join(DIR, "config.json");
const ITEMS_FILE = path.join(DIR, "items.json");
// On a host like Railway, point DATA_DIR at a mounted volume so state survives redeploys.
const DATA_DIR = process.env.DATA_DIR || DIR;
fs.mkdirSync(DATA_DIR, { recursive: true }); // e.g. /data when no volume is attached
const SEEN_FILE = path.join(DATA_DIR, "seen.json");
const API = "https://api.demand.gg/api/g/apl/auction/feed";
const SITE = "https://www.demand.gg/apl/auction";

// Settings from environment variables (for hosts like Railway). They override config.json.
// Strip things that often get pasted along with a value: quotes, a trailing comma, "Bot ".
function clean(v) {
  return v.trim().replace(/,$/, "").trim().replace(/^["']|["']$/g, "").trim();
}

function envConfig() {
  const e = Object.fromEntries(Object.entries(process.env).map(([k, v]) => [k, k === "ITEMS" ? v : clean(v)]));
  const out = {};
  if (e.WEBHOOK_URL) out.webhookUrl = e.WEBHOOK_URL.trim();
  if (e.BOT_TOKEN) out.botToken = e.BOT_TOKEN.replace(/^Bot\s+/i, "");
  if (e.ALLOWED_GUILD_IDS) out.allowedGuildIds = e.ALLOWED_GUILD_IDS.split(",").map((x) => x.trim()).filter(Boolean);
  if (e.PING_USER_ID !== undefined) out.pingUserId = e.PING_USER_ID.trim();
  if (e.PING_ROLE_ID !== undefined) out.pingRoleId = e.PING_ROLE_ID.trim();
  if (e.PING_EVERYONE) out.pingEveryone = e.PING_EVERYONE.trim().toLowerCase() === "true";
  if (e.PING_EXISTING_ON_START) out.pingExistingOnStart = e.PING_EXISTING_ON_START.trim().toLowerCase() === "true";
  if (e.INTERVAL_SECONDS) out.intervalSeconds = Number(e.INTERVAL_SECONDS);
  if (e.MAX_TRACKS_PER_USER) out.maxTracksPerUser = Number(e.MAX_TRACKS_PER_USER);
  if (e.ITEMS) {
    try {
      out.items = JSON.parse(e.ITEMS);
    } catch {
      console.error("The ITEMS variable isn't valid JSON.");
      process.exit(1);
    }
  }
  return out;
}

function loadConfig() {
  const dryRun = process.argv.includes("--dry");
  let cfg = {};
  if (fs.existsSync(CONFIG_FILE)) {
    cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
  } else if (dryRun) {
    // Let --dry work straight from the example file.
    cfg = JSON.parse(fs.readFileSync(path.join(DIR, "config.example.json"), "utf8"));
  }
  cfg = { ...cfg, ...envConfig() };
  // No items in config.json or ITEMS? Use items.json.
  if ((!Array.isArray(cfg.items) || cfg.items.length === 0) && fs.existsSync(ITEMS_FILE)) {
    cfg.items = JSON.parse(fs.readFileSync(ITEMS_FILE, "utf8"));
  }
  if (!dryRun && (!cfg.webhookUrl || cfg.webhookUrl.includes("PASTE"))) {
    console.error("No webhook URL. Set webhookUrl in config.json or the WEBHOOK_URL variable.");
    process.exit(1);
  }
  if (!Array.isArray(cfg.items) || cfg.items.length === 0) {
    console.error("No items to watch. Add them to config.json, items.json or the ITEMS variable.");
    process.exit(1);
  }
  // Items can be plain strings or { name, maxPrice, minGrade, exact }.
  cfg.items = cfg.items.map((it) => (typeof it === "string" ? { name: it } : it));
  cfg.intervalSeconds = Math.max(15, cfg.intervalSeconds || 30);
  cfg.dryRun = dryRun;
  return cfg;
}

function loadSeen() {
  try {
    return new Map(Object.entries(JSON.parse(fs.readFileSync(SEEN_FILE, "utf8"))));
  } catch {
    return new Map();
  }
}

function saveSeen(seen) {
  // Forget lots that ended over a day ago so the file stays small.
  const cutoff = Date.now() - 24 * 3600 * 1000;
  for (const [id, endsAt] of seen) if (Date.parse(endsAt) < cutoff) seen.delete(id);
  fs.writeFileSync(SEEN_FILE, JSON.stringify(Object.fromEntries(seen)));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url) {
  const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (auction-watcher)" } });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} for ${url}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

// All live lots whose name matches the search, following pages.
async function searchLots(query) {
  const lots = new Map();
  let after = null;
  for (let page = 0; page < 10; page++) {
    const params = new URLSearchParams({ list: "ending", limit: "200", q: query });
    if (after) params.set("after", after);
    const data = await getJson(`${API}?${params}`);
    const batch = data.ending || [];
    let added = 0;
    for (const lot of batch) if (!lots.has(lot.id)) { lots.set(lot.id, lot); added++; }
    if (batch.length < 200 || added === 0) break;
    after = batch[batch.length - 1].endsAt;
    await sleep(500);
  }
  return [...lots.values()];
}

// Lowest to highest, as the site uses them. X is the top grade.
const GRADES = ["F", "E", "D", "C", "B", "A", "S", "X"];

function matches(lot, watch) {
  if (lot.status && lot.status !== "live") return false;
  if (watch.slug) {
    // Exact item, by the id at the end of its demand.gg values link.
    if (!lot.item || lot.item.slug !== watch.slug) return false;
  } else {
    const want = watch.name.toLowerCase();
    const names = [lot.name, lot.item && lot.item.name].filter(Boolean).map((n) => n.toLowerCase());
    const nameOk = watch.exact ? names.some((n) => n === want) : names.some((n) => n.includes(want));
    if (!nameOk) return false;
  }
  if (watch.shiny === true && lot.shiny !== true) return false;
  if (watch.shiny === false && lot.shiny === true) return false;
  if (watch.maxPrice != null) {
    const price = lot.buyNow && lot.buyNow <= watch.maxPrice ? lot.buyNow : lot.price;
    if (price > watch.maxPrice) return false;
  }
  if (watch.minGrade) {
    const have = GRADES.indexOf(String(lot.grade || "").toUpperCase());
    const want = GRADES.indexOf(String(watch.minGrade).toUpperCase());
    if (have < 0 || want < 0 || have < want) return false;
  }
  return true;
}

const fmt = (n) => (n == null ? "-" : Number(n).toLocaleString("en-US"));

function buildMessage(lot, cfg) {
  const pings = [];
  if (cfg.pingUserId) pings.push(`<@${cfg.pingUserId}>`);
  if (cfg.pingRoleId) pings.push(`<@&${cfg.pingRoleId}>`);
  if (cfg.pingEveryone) pings.push("@everyone");

  const item = lot.item || {};
  const fields = [
    { name: "Current bid", value: `${fmt(lot.price)} gems`, inline: true },
    { name: "Bids", value: String(lot.bids ?? 0), inline: true },
    { name: "Ends", value: `<t:${Math.floor(Date.parse(lot.endsAt) / 1000)}:R>`, inline: true },
  ];
  if (lot.buyNow) fields.push({ name: "Buy now", value: `${fmt(lot.buyNow)} gems`, inline: true });
  if (lot.qty > 1) fields.push({ name: "Quantity", value: String(lot.qty), inline: true });
  if (lot.grade) fields.push({ name: "Grade", value: lot.grade, inline: true });
  if (item.rarity) fields.push({ name: "Rarity", value: item.rarity, inline: true });
  fields.push({ name: "Seller", value: lot.sellerDisplay || lot.seller || "?", inline: true });

  return {
    username: "Auction Watcher",
    content: `${pings.join(" ")} **${lot.name || item.name}** is up for auction!`.trim(),
    allowed_mentions: {
      parse: cfg.pingEveryone ? ["everyone"] : [],
      users: cfg.pingUserId ? [cfg.pingUserId] : [],
      roles: cfg.pingRoleId ? [cfg.pingRoleId] : [],
    },
    embeds: [{
      title: lot.name || item.name,
      url: `${SITE}?q=${encodeURIComponent(item.name || lot.name)}`,
      color: 0xf5b301,
      thumbnail: item.image ? { url: item.image } : undefined,
      fields,
      footer: { text: `Lot ${lot.id}` },
      timestamp: new Date().toISOString(),
    }],
  };
}

async function sendWebhook(url, body) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.ok) return;
    if (res.status === 429) {
      const j = await res.json().catch(() => ({}));
      await sleep(((j.retry_after || 2) * 1000) + 250);
      continue;
    }
    throw new Error(`Webhook failed: HTTP ${res.status} ${await res.text()}`);
  }
}

async function checkOnce(cfg, seen, tracker) {
  let found = 0;
  // Channel items from config.json, plus each person's /track items.
  const watches = [...cfg.items, ...(tracker ? tracker.watches() : [])];
  // One site search per distinct search term, however many people watch it.
  const groups = new Map();
  for (const w of watches) {
    const q = (w.search || w.name).toLowerCase();
    if (!groups.has(q)) groups.set(q, []);
    groups.get(q).push(w);
  }
  for (const [q, group] of groups) {
    let lots;
    try {
      lots = await searchLots(q);
    } catch (e) {
      // 403/429: the site is refusing us. Stop this round instead of retrying every item.
      if (e.status === 403 || e.status === 429) throw e;
      console.error(`[${new Date().toLocaleTimeString()}] fetch failed for "${q}": ${e.message}`);
      continue;
    }
    for (const lot of lots) {
      for (const watch of group) {
        const key = watch.userId ? `u:${watch.userId}:${lot.id}` : lot.id;
        if (seen.has(key) || !matches(lot, watch)) continue;
        if (cfg.silent) {
          seen.set(key, lot.endsAt);
          found++;
          continue;
        }
        if (cfg.dryRun) {
          found++;
          seen.set(key, lot.endsAt);
          console.log(`  would ping: ${lot.name} | bid ${fmt(lot.price)} | buy now ${fmt(lot.buyNow)} | grade ${lot.grade || "-"} | ends ${lot.endsAt}`);
          continue;
        }
        if (watch.userId) {
          // DM only the person tracking it. Marked seen even if their DMs are closed, so it doesn't retry forever.
          const ok = await tracker.dm(watch.userId, lot, watch);
          seen.set(key, lot.endsAt);
          found++;
          if (ok) console.log(`[${new Date().toLocaleTimeString()}] DMed ${watch.userId}: ${lot.name} (${fmt(lot.price)} gems)`);
          await sleep(500);
          continue;
        }
        try {
          await sendWebhook(cfg.webhookUrl, buildMessage(lot, cfg));
          seen.set(key, lot.endsAt);
          found++;
          console.log(`[${new Date().toLocaleTimeString()}] pinged: ${lot.name} (${fmt(lot.price)} gems, lot ${lot.id})`);
          await sleep(1000);
        } catch (e) {
          console.error(e.message);
        }
      }
    }
    await sleep(500);
  }
  if (!cfg.dryRun) saveSeen(seen);
  return found;
}

async function main() {
  const cfg = loadConfig();
  const seen = loadSeen();
  console.log(`Watching ${cfg.items.length} item(s) every ${cfg.intervalSeconds}s: ${cfg.items.map((i) => i.name).join(", ")}`);
  if (process.argv.includes("--test")) {
    await sendWebhook(cfg.webhookUrl, { username: "Auction Watcher", content: "Test message: the webhook works." });
    console.log("Sent a test message.");
    return;
  }
  if (cfg.dryRun) {
    const n = await checkOnce(cfg, new Map());
    console.log(`Dry run: ${n} listing(s) would be pinged. Nothing was sent.`);
    return;
  }
  // With a bot token, people can /track items for themselves and get DMs.
  let tracker = null;
  if (cfg.botToken && !cfg.botToken.includes("PASTE")) {
    let startTracker;
    try {
      startTracker = require("./tracker.js");
    } catch (e) {
      console.error("Couldn't load the Discord part. Run `npm install` in this folder first.\n" + e.message);
      process.exit(1);
    }
    tracker = await startTracker(cfg, { searchLots, matches, buildMessage, seen });
  }

  let primed = cfg.pingExistingOnStart; // until the first good round, record instead of pinging
  let blockedSince = null;
  let backoffMin = 5;
  const notify = (text) =>
    sendWebhook(cfg.webhookUrl, { username: "Auction Watcher", content: text }).catch((e) => console.error(e.message));

  for (;;) {
    try {
      if (!primed) {
        // Record what is already listed so only new listings ping.
        const n = await checkOnce({ ...cfg, silent: true }, seen, tracker);
        console.log(`Skipped ${n} listing(s) that were already up. Watching for new ones...`);
        primed = true;
      } else {
        const n = await checkOnce(cfg, seen, tracker);
        if (n === 0) console.log(`[${new Date().toLocaleTimeString()}] nothing new`);
      }
      if (blockedSince) {
        console.log(`[${new Date().toLocaleTimeString()}] the site is answering again`);
        await notify("The auction site is answering again. Watching resumed.");
        blockedSince = null;
        backoffMin = 5;
      }
      await sleep(cfg.intervalSeconds * 1000);
    } catch (e) {
      if (e.status !== 403 && e.status !== 429) throw e;
      if (!blockedSince) {
        blockedSince = Date.now();
        await notify(`The auction site is refusing this server (HTTP ${e.status}), so I can't check listings. I'll keep retrying, slowly.`);
      }
      console.error(`[${new Date().toLocaleTimeString()}] site refused the request (HTTP ${e.status}). Waiting ${backoffMin} min before trying again.`);
      await sleep(backoffMin * 60 * 1000);
      backoffMin = Math.min(backoffMin * 2, 60);
    }
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
