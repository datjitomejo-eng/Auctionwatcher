// Discord side: /track, /untrack and /mylist, DMs to whoever tracks an item,
// and world boss alerts (boss.js).
// Each person's list is saved in tracks.json.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const {
  Client, GatewayIntentBits, Events, MessageFlags, SlashCommandBuilder,
} = require("discord.js");
const boss = require("./boss.js");

const DATA_DIR = process.env.DATA_DIR || __dirname;
fs.mkdirSync(DATA_DIR, { recursive: true }); // e.g. /data when no volume is attached
const TRACKS_FILE = path.join(DATA_DIR, "tracks.json");
const SEARCH_API = "https://api.demand.gg/api/g/apl/search";
const EPHEMERAL = { flags: MessageFlags.Ephemeral };

// Words with apostrophes or stars confuse the site's search, so search without them.
function searchFor(name) {
  const words = name.split(/\s+/).filter((w) => w && !/['’★]/.test(w));
  return words.length ? words.join(" ") : name;
}

function loadTracks() {
  try {
    return JSON.parse(fs.readFileSync(TRACKS_FILE, "utf8"));
  } catch {
    return {};
  }
}

function describe(t) {
  const bits = [t.label];
  if (t.minGrade) bits.push(`grade ${t.minGrade}+`);
  if (t.shiny === true) bits.push("shiny only");
  if (t.shiny === false) bits.push("no shiny");
  if (t.maxPrice != null) bits.push(`max ${Number(t.maxPrice).toLocaleString("en-US")} gems`);
  return bits.join(", ");
}

const commands = [
  new SlashCommandBuilder()
    .setName("track")
    .setDescription("Get a DM when this item is listed on the auction house")
    .addStringOption((o) => o.setName("item").setDescription("Start typing the item name").setRequired(true).setAutocomplete(true))
    .addStringOption((o) => o.setName("min_grade").setDescription("Lowest grade to tell you about")
      .addChoices(...["D", "C", "B", "A", "S", "X"].map((g) => ({ name: g, value: g }))))
    .addStringOption((o) => o.setName("shiny").setDescription("Shiny or not (default: either)")
      .addChoices({ name: "Shiny only", value: "only" }, { name: "Not shiny", value: "no" }))
    .addIntegerOption((o) => o.setName("max_price").setDescription("Only if the bid or buy-now is at or under this many gems").setMinValue(1)),
  new SlashCommandBuilder()
    .setName("untrack")
    .setDescription("Stop tracking an item")
    .addStringOption((o) => o.setName("item").setDescription("One of your tracked items").setRequired(true).setAutocomplete(true)),
  new SlashCommandBuilder()
    .setName("mylist")
    .setDescription("Show the items you're tracking"),
].map((c) => c.toJSON()).concat(boss.commands);

module.exports = async function startTracker(cfg, deps) {
  const { searchLots, matches, buildMessage, seen } = deps;
  const tracks = loadTracks();
  const maxPerUser = cfg.maxTracksPerUser || 10;
  const allowed = Array.isArray(cfg.allowedGuildIds) ? cfg.allowedGuildIds.filter(Boolean) : [];
  const saveTracks = () => fs.writeFileSync(TRACKS_FILE, JSON.stringify(tracks, null, 2));
  const dmFailed = new Set();

  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  const bossAlerts = boss.createBoss(cfg, { client });

  async function setupGuild(guild) {
    if (allowed.length && !allowed.includes(guild.id)) {
      console.log(`Leaving server "${guild.name}" (${guild.id}): not in allowedGuildIds.`);
      await guild.leave().catch((e) => console.error(e.message));
      return;
    }
    await guild.commands.set(commands).catch((e) => console.error(`Couldn't add commands in "${guild.name}": ${e.message}`));
  }

  client.on(Events.GuildCreate, setupGuild);

  client.on(Events.InteractionCreate, async (i) => {
    try {
      if (i.isAutocomplete()) return await autocomplete(i);
      if (!i.isChatInputCommand()) return;
      if (i.commandName === "track") return await track(i);
      if (i.commandName === "untrack") return await untrack(i);
      if (i.commandName === "mylist") return await mylist(i);
      if (i.commandName.startsWith("boss")) return await bossAlerts.handle(i);
    } catch (e) {
      console.error(`Command error: ${e.message}`);
      const msg = { content: "Something went wrong, try again in a moment.", ...EPHEMERAL };
      if (i.isRepliable()) (i.deferred || i.replied ? i.editReply(msg) : i.reply(msg)).catch(() => {});
    }
  });

  let lastSearchError = 0;
  async function autocomplete(i) {
    const focused = i.options.getFocused().trim();
    if (i.commandName === "untrack") {
      const mine = tracks[i.user.id] || [];
      const choices = mine
        .filter((t) => describe(t).toLowerCase().includes(focused.toLowerCase()))
        .slice(0, 25)
        .map((t) => ({ name: describe(t).slice(0, 100), value: t.id }));
      return i.respond(choices);
    }
    if (focused.length < 2) return i.respond([]);
    // Always offer what was typed, so /track still works if the site search fails.
    const typed = { name: `${focused} (any item with this in its name)`, value: `n:${focused}` };
    let results = [];
    try {
      const res = await fetch(`${SEARCH_API}?q=${encodeURIComponent(focused)}`, {
        headers: { "User-Agent": "Mozilla/5.0 (auction-watcher)" },
        signal: AbortSignal.timeout(2500), // Discord allows 3 seconds
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      results = (j.groups || []).filter((g) => g.type === "items").flatMap((g) => g.results || []);
    } catch (e) {
      if (Date.now() - lastSearchError > 60000) {
        lastSearchError = Date.now();
        console.error(`Item search failed (${e.message}); suggesting the typed name instead.`);
      }
    }
    const choices = [];
    for (const r of results) {
      const forms = r.forms || [];
      if (forms.length > 1) {
        choices.push({ name: `${r.name} (every version)`, value: `n:${r.name}` });
        for (const f of forms) choices.push({ name: `${r.name} ${f.label} only`, value: `s:${f.slug}:${r.name} ${f.label}` });
      } else {
        choices.push({ name: r.name, value: `s:${r.slug}:${r.name}` });
      }
    }
    const list = choices.slice(0, 24);
    if (!list.some((c) => c.value === typed.value)) list.push(typed);
    return i.respond(list.map((c) => ({ name: c.name.slice(0, 100), value: c.value.slice(0, 100) })));
  }

  async function track(i) {
    await i.deferReply(EPHEMERAL);
    const mine = (tracks[i.user.id] = tracks[i.user.id] || []);
    if (mine.length >= maxPerUser) {
      return i.editReply(`You're already tracking ${maxPerUser} items, the most allowed. Remove one with /untrack first.`);
    }
    const raw = i.options.getString("item", true).trim();
    const t = { id: crypto.randomUUID().slice(0, 8) };
    if (raw.startsWith("s:")) {
      const [, slug, ...rest] = raw.split(":");
      t.slug = slug;
      t.label = rest.join(":") || slug;
      t.search = searchFor(t.label);
    } else {
      const name = raw.startsWith("n:") ? raw.slice(2) : raw;
      if (name.length < 3) return i.editReply("Type at least 3 letters of the item name, then pick it from the list.");
      t.name = name;
      t.label = raw.startsWith("n:") ? `${name} (every version)` : name;
      t.search = searchFor(name);
    }
    const g = i.options.getString("min_grade");
    if (g) t.minGrade = g;
    const s = i.options.getString("shiny");
    if (s === "only") t.shiny = true;
    if (s === "no") t.shiny = false;
    const p = i.options.getInteger("max_price");
    if (p != null) t.maxPrice = p;

    // Listings already up count as seen, so only new ones send a DM.
    let note = "";
    try {
      const lots = await searchLots(t.search);
      let n = 0;
      for (const lot of lots) {
        if (!matches(lot, t)) continue;
        seen.set(`u:${i.user.id}:${lot.id}`, lot.endsAt);
        n++;
      }
      if (n) note = `\n${n} matching item${n === 1 ? " is" : "s are"} up right now.`;
    } catch {
      note = "\nI couldn't reach the auction site just now, so you may get DMs for listings that are already up.";
    }
    mine.push(t);
    saveTracks();
    console.log(`${i.user.tag} tracks: ${describe(t)}`);
    return i.editReply(
      `Tracking **${describe(t)}**. I'll DM you when a new one is listed.${note}\n` +
      "If you don't get a DM, then message me."
    );
  }

  async function untrack(i) {
    const mine = tracks[i.user.id] || [];
    const id = i.options.getString("item", true);
    const idx = mine.findIndex((t) => t.id === id || t.label.toLowerCase() === id.toLowerCase());
    if (idx < 0) return i.reply({ content: "That isn't on your list. Pick one from the suggestions.", ...EPHEMERAL });
    const [t] = mine.splice(idx, 1);
    if (!mine.length) delete tracks[i.user.id];
    saveTracks();
    return i.reply({ content: `Stopped tracking **${describe(t)}**.`, ...EPHEMERAL });
  }

  async function mylist(i) {
    const mine = tracks[i.user.id] || [];
    const text = mine.length
      ? `You're tracking (${mine.length}/${maxPerUser}):\n${mine.map((t) => `• ${describe(t)}`).join("\n")}`
      : "You aren't tracking anything. Add an item with /track.";
    return i.reply({ content: text, ...EPHEMERAL });
  }

  const ready = new Promise((resolve) => client.once(Events.ClientReady, resolve));
  try {
    await client.login(cfg.botToken);
  } catch (e) {
    if (e.code === "TokenInvalid") {
      console.error(
        "Discord rejected the bot token. Copy a fresh one from the Developer Portal (Bot > Reset Token)\n" +
          "and paste it as BOT_TOKEN / botToken with nothing else: no quotes, no spaces, no comma."
      );
      await client.destroy().catch(() => {});
      process.exitCode = 1;
      setTimeout(() => process.exit(1), 500);
      return new Promise(() => {});
    }
    throw e;
  }
  await ready;
  for (const guild of client.guilds.cache.values()) await setupGuild(guild);
  console.log(`Discord bot online as ${client.user.tag} in ${client.guilds.cache.size} server(s).`);
  bossAlerts.start();

  return {
    // Every person's tracks, as watches for the checking loop.
    watches() {
      return Object.entries(tracks).flatMap(([userId, list]) => list.map((t) => ({ ...t, userId })));
    },
    async dm(userId, lot, watch) {
      // Skip if they untracked it while this check was running.
      if (!(tracks[userId] || []).some((x) => x.id === watch.id)) return;
      try {
        const user = await client.users.fetch(userId);
        const msg = buildMessage(lot, {});
        await user.send({
          content: `**${lot.name || lot.item?.name}** is up for auction! (you're tracking ${describe(watch)})`,
          embeds: msg.embeds,
        });
        dmFailed.delete(userId);
        return true;
      } catch (e) {
        if (!dmFailed.has(userId)) console.error(`Couldn't DM ${userId}: ${e.message}`);
        dmFailed.add(userId);
        return false;
      }
    },
  };
};
