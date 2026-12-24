#!/usr/bin/env node
/*
 * Awake regional quests feed updater.
 *
 * Sources (public, free):
 * - user-quests-us.json from ComunidadeEscoteiros/discord-api-tracker
 *   -> mapped under "US".
 * - quest.json from the same tracker (global quest configs)
 *   -> active quests not already in US mapped under "GLOBAL".
 *
 * Output schema (quests.json):
 * { "updatedAt": "ISO_TIMESTAMP",
 *   "countries": { "US": { "name": "United States", "flag": "🇺🇸",
 *     "quests": [ { "id": "...", "name": "...", "type": "..." } ] } } }
 *
 * Only currently-active quests are kept (starts_at <= now < expires_at
 * when those fields exist). The file is rewritten only when the
 * country/quest data actually changes. Feed failures never crash the
 * run: a failed source is skipped, and if both fail the existing
 * quests.json is kept as-is.
 *
 * Env overrides: QUESTS_US_URL, QUESTS_GLOBAL_URL.
 *
 * Optional multi-country hook: set REGIONAL_API_URL (repo variable) to an
 * endpoint returning per-country quests in this shape:
 *   { "countries": { "GB": { "quests": [ { "id": "...", "name": "...",
 *     "type": "..." } ] }, ... } }
 * Quests are merged into the matching country buckets (deduplicated by
 * id). Unknown country codes are added with a generated name/flag.
 * If unset or unreachable, the US + GLOBAL feeds keep working as-is.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const FILE = path.join(__dirname, "..", "quests.json");
const US_URL =
  process.env.QUESTS_US_URL ||
  "https://raw.githubusercontent.com/ComunidadeEscoteiros/discord-api-tracker/refs/heads/main/user-quests-us.json";
const REGIONAL_API_URL = process.env.REGIONAL_API_URL || "";
const GLOBAL_URL =
  process.env.QUESTS_GLOBAL_URL ||
  "https://raw.githubusercontent.com/ComunidadeEscoteiros/discord-api-tracker/refs/heads/main/quest.json";

const COUNTRIES = {
  GLOBAL: { name: "Global", flag: "🌐" },
  US: { name: "United States", flag: "🇺🇸" },
  GB: { name: "United Kingdom", flag: "🇬🇧" },
  DE: { name: "Germany", flag: "🇩🇪" },
  CA: { name: "Canada", flag: "🇨🇦" },
  FR: { name: "France", flag: "🇫🇷" },
  ES: { name: "Spain", flag: "🇪🇸" },
  IT: { name: "Italy", flag: "🇮🇹" },
  PL: { name: "Poland", flag: "🇵🇱" },
  ID: { name: "Indonesia", flag: "🇮🇩" },
  MX: { name: "Mexico", flag: "🇲🇽" },
  TH: { name: "Thailand", flag: "🇹🇭" },
};

function questConfig(entry) {
  if (!entry || typeof entry !== "object") return null;
  // user-quests-*.json wraps configs: { id, config: {...} }
  // quest.json is a flat array of configs.
  return entry.config && typeof entry.config === "object" ? entry.config : entry;
}

function isActive(cfg, now) {
  const start = Date.parse(cfg.starts_at || "");
  const end = Date.parse(cfg.expires_at || "");
  if (!Number.isNaN(start) && now < start) return false;
  if (!Number.isNaN(end) && now >= end) return false;
  return true;
}

function questType(cfg) {
  const tasks =
    cfg.task_config_v2?.tasks && typeof cfg.task_config_v2.tasks === "object"
      ? Object.keys(cfg.task_config_v2.tasks)
      : cfg.task_config?.tasks && typeof cfg.task_config.tasks === "object"
        ? Object.keys(cfg.task_config.tasks)
        : [];
  if (!tasks.length) return "";
  // Prefer the primary task over its mobile variant.
  return tasks.find((t) => t !== "WATCH_VIDEO_ON_MOBILE") || tasks[0];
}

function normalizeQuest(entry, now) {
  const cfg = questConfig(entry);
  if (!cfg) return null;
  const id = String(entry.id ?? cfg.id ?? "").trim();
  if (!id) return null;
  if (!isActive(cfg, now)) return null;
  const name =
    cfg.messages?.quest_name ||
    cfg.messages?.game_title ||
    cfg.application?.name ||
    "Untitled quest";
  return { id, name: String(name).trim() || "Untitled quest", type: questType(cfg) };
}

function extractQuests(raw, now) {
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(raw?.quests)
      ? raw.quests
      : [];
  const byId = new Map();
  for (const entry of list) {
    const q = normalizeQuest(entry, now);
    if (q && !byId.has(q.id)) byId.set(q.id, q);
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

async function fetchJson(url, label) {
  const resp = await fetch(url, {
    headers: { accept: "application/json", "user-agent": "awake-quests-feed" },
  });
  if (!resp.ok) throw new Error(`${label} fetch failed: HTTP ${resp.status}`);
  return resp.json();
}

function readCurrent() {
  try {
    return JSON.parse(fs.readFileSync(FILE, "utf8"));
  } catch {
    return null;
  }
}

async function main() {
  const now = Date.now();
  const [usResult, globalResult] = await Promise.allSettled([
    fetchJson(US_URL, "US feed"),
    fetchJson(GLOBAL_URL, "Global feed"),
  ]);

  const usQuests =
    usResult.status === "fulfilled" ? extractQuests(usResult.value, now) : null;
  if (usResult.status === "rejected") {
    console.warn(`US feed unavailable: ${usResult.reason.message}`);
  }
  let globalQuests =
    globalResult.status === "fulfilled"
      ? extractQuests(globalResult.value, now)
      : null;
  if (globalResult.status === "rejected") {
    console.warn(`Global feed unavailable: ${globalResult.reason.message}`);
  }

  if (!usQuests && !globalQuests) {
    const current = readCurrent();
    if (current?.countries) {
      console.warn("Both feeds unavailable; keeping existing quests.json.");
      return;
    }
    throw new Error("Both feeds unavailable and no valid quests.json exists.");
  }

  const usIds = new Set((usQuests || []).map((q) => q.id));
  if (globalQuests) globalQuests = globalQuests.filter((q) => !usIds.has(q.id));

  const countries = {};
  for (const [code, meta] of Object.entries(COUNTRIES)) {
    countries[code] = {
      name: meta.name,
      flag: meta.flag,
      quests: code === "US" ? usQuests || [] : code === "GLOBAL" ? globalQuests || [] : [],
    };
  }

  if (REGIONAL_API_URL) {
    try {
      const regional = await fetchJson(REGIONAL_API_URL, "Regional API");
      const regionalCountries =
        regional?.countries && typeof regional.countries === "object"
          ? regional.countries
          : {};
      for (const [rawCode, entry] of Object.entries(regionalCountries)) {
        const code = String(rawCode).toUpperCase();
        const quests = (Array.isArray(entry?.quests) ? entry.quests : [])
          .filter((q) => q && q.id != null && String(q.id).trim())
          .map((q) => ({
            id: String(q.id).trim(),
            name: String(q.name || "Untitled quest").trim(),
            type: String(q.type || "").trim(),
          }));
        if (!countries[code]) {
          countries[code] = {
            name: String(entry?.name || code),
            flag: String(entry?.flag || "🌐"),
            quests: [],
          };
        }
        const seen = new Set(countries[code].quests.map((q) => q.id));
        for (const q of quests) {
          if (!seen.has(q.id)) {
            countries[code].quests.push(q);
            seen.add(q.id);
          }
        }
        countries[code].quests.sort((a, b) => a.name.localeCompare(b.name));
      }
    } catch (err) {
      console.warn(`Regional API unavailable: ${err.message}`);
    }
  }

  const current = readCurrent();
  if (
    current?.countries &&
    JSON.stringify(current.countries) === JSON.stringify(countries)
  ) {
    console.log("Regional quest data unchanged; quests.json left as is.");
    return;
  }

  const out = { updatedAt: new Date().toISOString(), countries };
  fs.writeFileSync(FILE, JSON.stringify(out, null, 2) + "\n", "utf8");
  const summary = Object.entries(countries)
    .filter(([, c]) => c.quests.length)
    .map(([code, c]) => `${code}=${c.quests.length}`)
    .join(" ");
  console.log(`quests.json updated: ${summary || "no active quests"}`);
}

main().catch((err) => {
  console.error(`update_quests failed: ${err.message}`);
  process.exit(1);
});
