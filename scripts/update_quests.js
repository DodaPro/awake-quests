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
const DISCORDQUEST_API_URL =
  process.env.DISCORDQUEST_API_URL || "https://api.discordquest.com/api/quests";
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

/*
 * api.discordquest.com entries carry no explicit region field; regional
 * variants are inferred from the application/CTA link (country TLD or
 * locale path like /en-us/) and, failing that, the quest-name language.
 * Anything unresolved stays GLOBAL. Inference is best-effort by design.
 */
const TLD_COUNTRY = {
  mx: "MX", ca: "CA", es: "ES", de: "DE", fr: "FR", it: "IT",
  pl: "PL", id: "ID", th: "TH", uk: "GB", br: "BR", au: "AU",
  jp: "JP", kr: "KR", nl: "NL", pt: "PT", tr: "TR", ar: "AR",
  cl: "CL", co: "CO", pe: "PE", ph: "PH", vn: "VN", in: "IN",
};

function inferRegion(cfg) {
  const link = cfg.application?.link || cfg.cta_config?.link || "";
  try {
    const url = new URL(link);
    const locale = url.pathname.match(/\/([a-z]{2})-([a-z]{2})(\/|$)/i);
    if (locale) return locale[2].toUpperCase();
    const parts = url.hostname.toLowerCase().split(".");
    const tld = parts[parts.length - 1];
    if (TLD_COUNTRY[tld]) return TLD_COUNTRY[tld];
    if (parts.length >= 3 && TLD_COUNTRY[parts[parts.length - 2]]) {
      return TLD_COUNTRY[parts[parts.length - 2]];
    }
  } catch {}
  const name = `${cfg.messages?.quest_name || ""} ${cfg.messages?.game_title || ""}`;
  if (/[가-힣]/.test(name)) return "KR";
  if (/[぀-ゟ゠-ヿ]/.test(name)) return "JP";
  if (/[一-鿿]/.test(name)) return "CN";
  if (/[Ѐ-ӿ]/.test(name)) return "RU";
  if (/[؀-ۿ]/.test(name)) return "AR";
  if (/[ก-๛]/.test(name)) return "TH";
  return "GLOBAL";
}

function extractRegionalQuests(raw, now) {
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.quests) ? raw.quests : [];
  const byRegion = new Map();
  const seen = new Set();
  for (const entry of list) {
    const cfg = questConfig(entry);
    const quest = normalizeQuest(entry, now);
    if (!cfg || !quest || seen.has(quest.id)) continue;
    seen.add(quest.id);
    const region = inferRegion(cfg);
    if (!byRegion.has(region)) byRegion.set(region, []);
    byRegion.get(region).push(quest);
  }
  for (const quests of byRegion.values()) {
    quests.sort((a, b) => a.name.localeCompare(b.name));
  }
  return byRegion;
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
  const [usResult, globalResult, discordQuestResult] = await Promise.allSettled([
    fetchJson(US_URL, "US feed"),
    fetchJson(GLOBAL_URL, "Global feed"),
    fetchJson(DISCORDQUEST_API_URL, "discordquest.com feed"),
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

  const regionalByCountry =
    discordQuestResult.status === "fulfilled"
      ? extractRegionalQuests(discordQuestResult.value, now)
      : null;
  if (discordQuestResult.status === "rejected") {
    console.warn(
      `discordquest.com feed unavailable: ${discordQuestResult.reason.message}`,
    );
  }

  if (!usQuests && !globalQuests && !regionalByCountry) {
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

  if (regionalByCountry) {
    // A quest the discordquest feed ties to a country wins over the
    // GLOBAL bucket it may already sit in from the tracker feed.
    const regionById = new Map();
    for (const [code, quests] of regionalByCountry.entries()) {
      if (code === "GLOBAL") continue;
      for (const q of quests) regionById.set(q.id, code);
    }
    if (countries.GLOBAL) {
      countries.GLOBAL.quests = countries.GLOBAL.quests.filter(
        (q) => !regionById.has(q.id),
      );
    }
    const placed = new Set();
    for (const country of Object.values(countries)) {
      for (const q of country.quests) placed.add(q.id);
    }
    for (const [code, quests] of regionalByCountry.entries()) {
      if (!countries[code]) {
        countries[code] = { name: code, flag: "🌐", quests: [] };
      }
      for (const q of quests) {
        if (placed.has(q.id)) continue;
        countries[code].quests.push(q);
        placed.add(q.id);
      }
      countries[code].quests.sort((a, b) => a.name.localeCompare(b.name));
    }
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
