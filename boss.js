// World boss alerts: DMs everyone who opted in when the boss spawns.
// The boss spawns on a fixed schedule (every bossIntervalHours, default 6) and
// stays up for bossWindowMinutes (default 60). State is saved in boss.json:
// { anchor: a known spawn time in ms, subscribers: [userId], lastAnnounced: ms }.

const fs = require("fs");
const path = require("path");
const { MessageFlags, SlashCommandBuilder, PermissionFlagsBits } = require("discord.js");

const DATA_DIR = process.env.DATA_DIR || __dirname;
const BOSS_FILE = path.join(DATA_DIR, "boss.json");
const EPHEMERAL = { flags: MessageFlags.Ephemeral };

const commands = [
  new SlashCommandBuilder()
    .setName("bossalerts")
    .setDescription("Get a DM when the world boss spawns")
    .addStringOption((o) => o.setName("state").setDescription("Turn boss DMs on or off").setRequired(true)
      .addChoices({ name: "On", value: "on" }, { name: "Off", value: "off" })),
  new SlashCommandBuilder()
    .setName("bossnext")
    .setDescription("When the next world boss spawns"),
  new SlashCommandBuilder()
    .setName("bosssync")
    .setDescription("Fix the boss timer using the in-game countdown")
    .addStringOption((o) => o.setName("next_in").setDescription("The in-game \"next in\" countdown, like 5:18:44").setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
].map((c) => c.toJSON());

// "5:18:44" -> ms, "18:44" -> ms (minutes:seconds), "45" -> 45 minutes.
function parseCountdown(text) {
  const parts = String(text).trim().split(":").map((p) => p.trim());
  if (!parts.length || parts.length > 3 || parts.some((p) => !/^\d+$/.test(p))) return null;
  const n = parts.map(Number);
  const [h, m, s] = n.length === 3 ? n : n.length === 2 ? [0, n[0], n[1]] : [0, n[0], 0];
  if (m > 59 && n.length > 1) return null;
  if (s > 59) return null;
  return ((h * 60 + m) * 60 + s) * 1000;
}

const ts = (ms, style) => `<t:${Math.floor(ms / 1000)}:${style}>`;

function createBoss(cfg, { client, now = () => Date.now(), log = console.log } = {}) {
  const interval = (Number(cfg.bossIntervalHours) || 6) * 3600e3;
  const windowMs = (Number(cfg.bossWindowMinutes) || 60) * 60e3;
  let state = { subscribers: [] };
  try {
    state = { ...state, ...JSON.parse(fs.readFileSync(BOSS_FILE, "utf8")) };
  } catch {}
  if (!state.anchor && cfg.bossFirstSpawn) state.anchor = Date.parse(cfg.bossFirstSpawn);
  const save = () => fs.writeFileSync(BOSS_FILE, JSON.stringify(state, null, 2));

  // The most recent spawn at or before t, and the next one after t.
  function lastSpawn(t) {
    if (!state.anchor) return null;
    return state.anchor + Math.floor((t - state.anchor) / interval) * interval;
  }
  function nextSpawn(t) {
    const last = lastSpawn(t);
    return last == null ? null : last + interval;
  }

  async function announce(spawn) {
    const end = spawn + windowMs;
    const content =
      `⚔️ **The world boss is up!** You have until ${ts(end, "t")} (${ts(end, "R")}) to defeat it.\n` +
      `Next one: ${ts(spawn + interval, "f")}. Turn these off with /bossalerts off.`;
    let sent = 0;
    for (const id of [...state.subscribers]) {
      try {
        const user = await client.users.fetch(id);
        await user.send(content);
        sent++;
      } catch (e) {
        log(`Couldn't send boss DM to ${id}: ${e.message}`);
      }
    }
    log(`World boss spawned: DMed ${sent}/${state.subscribers.length} people.`);
  }

  // Runs every few seconds. Announces a spawn once, if its hour isn't over yet.
  async function tick() {
    const t = now();
    const spawn = lastSpawn(t);
    // Ignore spawns before the known start time; the countdown is the source of truth.
    if (spawn == null || spawn < state.anchor || t >= spawn + windowMs) return;
    if (state.lastAnnounced && state.lastAnnounced >= spawn) return;
    state.lastAnnounced = spawn;
    save();
    await announce(spawn);
  }

  async function handle(i) {
    if (i.commandName === "bossalerts") {
      const on = i.options.getString("state", true) === "on";
      const has = state.subscribers.includes(i.user.id);
      if (on && !has) state.subscribers.push(i.user.id);
      if (!on && has) state.subscribers = state.subscribers.filter((id) => id !== i.user.id);
      save();
      const next = nextSpawn(now());
      const when = next ? ` Next spawn: ${ts(next, "f")} (${ts(next, "R")}).` : "";
      return i.reply({
        content: on
          ? `Boss alerts are **on**. I'll DM you when the world boss spawns.${when}\nIf you don't get a DM, then message me.`
          : "Boss alerts are **off**.",
        ...EPHEMERAL,
      });
    }
    if (i.commandName === "bossnext") {
      const t = now();
      const last = lastSpawn(t);
      if (last == null) return i.reply({ content: "The boss timer isn't set yet. An admin can set it with /bosssync.", ...EPHEMERAL });
      const up = last >= state.anchor && t < last + windowMs ? `The boss is **up now**, ends ${ts(last + windowMs, "R")}.\n` : "";
      return i.reply({ content: `${up}Next world boss: ${ts(last + interval, "f")} (${ts(last + interval, "R")}).`, ...EPHEMERAL });
    }
    if (i.commandName === "bosssync") {
      const ms = parseCountdown(i.options.getString("next_in", true));
      if (ms == null || ms > interval) {
        return i.reply({ content: "Type the countdown like `5:18:44` (hours:minutes:seconds).", ...EPHEMERAL });
      }
      state.anchor = now() + ms;
      state.lastAnnounced = state.anchor - interval; // don't announce the one before it
      save();
      log(`Boss timer synced by ${i.user.tag}: next spawn ${new Date(state.anchor).toLocaleString()}.`);
      return i.reply({ content: `Boss timer set. Next world boss: ${ts(state.anchor, "f")} (${ts(state.anchor, "R")}).`, ...EPHEMERAL });
    }
  }

  return {
    handle,
    tick,
    start() {
      if (!state.anchor) log("World boss timer isn't set. Use /bosssync with the in-game countdown.");
      else log(`World boss alerts: ${state.subscribers.length} subscriber(s), next spawn ${new Date(nextSpawn(now())).toLocaleString()}.`);
      tick().catch((e) => log(`Boss check failed: ${e.message}`));
      setInterval(() => tick().catch((e) => log(`Boss check failed: ${e.message}`)), 15000);
    },
    state: () => state,
  };
}

module.exports = { commands, createBoss, parseCountdown, BOSS_FILE };
