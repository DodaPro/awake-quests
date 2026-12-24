#!/usr/bin/env node
/*
 * Awake regional quests feed updater.
 *
 * Behavior:
 * - If QUESTS_SOURCE_URL is set (repo variable), fetch JSON from it,
 *   validate + normalize it to the Awake schema, and write quests.json
 *   only when the country/quest data actually changed.
 * - If it is not set, validate the existing quests.json and leave it
 *   untouched, so scheduled runs stay green without fake commits.
 *
 * Expected schema:
 * { "updatedAt": "ISO_TIMESTAMP",
 *   "countries": { "US": { "name": "United States", "flag": "🇺🇸",
 *     "quests": [ { "id": "...", "name": "...", "type": "..." } ] } } }
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const FILE = path.join(__dirname, "..", "quests.json");
const SOURCE_URL = process.env.QUESTS_SOURCE_URL || "";

function normalize(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Feed must be a JSON object.");
  }
  const countriesIn =
    raw.countries && typeof raw.countries === "object" && !Array.isArray(raw.countries)
      ? raw.countries
      : null;
  if (!countriesIn) throw new Error('Feed is missing a "countries" object.');

  const countries = {};
  for (const code of Object.keys(countriesIn).sort()) {
    const entry = countriesIn[code];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const quests = (Array.isArray(entry.quests) ? entry.quests : [])
      .filter((q) => q && typeof q === "object" && q.id != null && String(q.id).trim())
      .map((q) => ({
        id: String(q.id).trim(),
        name:
          typeof q.name === "string" && q.name.trim() ? q.name.trim() : "Untitled quest",
        type: typeof q.type === "string" ? q.type.trim() : "",
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
    countries[String(code).toUpperCase()] = {
      name:
        typeof entry.name === "string" && entry.name.trim()
          ? entry.name.trim()
          : String(code).toUpperCase(),
      flag: typeof entry.flag === "string" && entry.flag.trim() ? entry.flag.trim() : "🌐",
      quests,
    };
  }
  return countries;
}

function readCurrent() {
  try {
    return JSON.parse(fs.readFileSync(FILE, "utf8"));
  } catch {
    return null;
  }
}

async function main() {
  const current = readCurrent();
  const currentCountries = current ? normalize(current) : null;

  if (!SOURCE_URL) {
    if (!currentCountries) {
      throw new Error("quests.json is missing or invalid, and no QUESTS_SOURCE_URL is set.");
    }
    console.log(
      "QUESTS_SOURCE_URL is not set; quests.json validated, no changes made.",
    );
    return;
  }

  const resp = await fetch(SOURCE_URL, {
    headers: { accept: "application/json", "user-agent": "awake-quests-feed" },
  });
  if (!resp.ok) throw new Error(`Source fetch failed: HTTP ${resp.status}`);
  const nextCountries = normalize(await resp.json());

  if (JSON.stringify(nextCountries) === JSON.stringify(currentCountries)) {
    console.log("Regional quest data unchanged; quests.json left as is.");
    return;
  }

  const out = { updatedAt: new Date().toISOString(), countries: nextCountries };
  fs.writeFileSync(FILE, JSON.stringify(out, null, 2) + "\n", "utf8");
  const total = Object.values(nextCountries).reduce((n, c) => n + c.quests.length, 0);
  console.log(
    `quests.json updated: ${Object.keys(nextCountries).length} countries, ${total} quests.`,
  );
}

main().catch((err) => {
  console.error(`update_quests failed: ${err.message}`);
  process.exit(1);
});
