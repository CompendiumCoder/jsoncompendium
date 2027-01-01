// Checks every compendium file with Beholden's own importer, in a database in memory.
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";

const folder = import.meta.dirname;
const beholden = path.resolve(folder, "../beholden");
const load = (file) => import(pathToFileURL(path.join(beholden, file)).href);
(await load("node_modules/tsx/dist/esm/api/index.mjs")).register();
const { openDb } = await load("server/src/lib/db.ts");
const { seedDefaultSrdCompendium } = await load("server/src/services/compendium/defaultSrdCompendium.ts");
const { importNativeCompendiumDocument, previewNativeCompendiumDocument, parseNativeCompendiumDocument, exportNativeCompendiumBatch } =
  await load("server/src/services/compendium/nativeCompendium.ts");

const { lostFields } = await load("server/src/services/compendium/lostFields.ts");

// The two rulebooks are imported first.
const bases = ["WotC_2024_only.json", "WotC_5e_Combined.json"];
// Files that only import after another one.
const needs = {
  "5e_spells_to_5.5e.json": ["WotC_2024_only.json"],
  "TA - Monsters.json": ["WotC_2024_only.json"],
};
// How many entries are known to have no source.
const withoutSource = { "WotC_2024_only.json": 25 };
const files = [...bases, ...fs.readdirSync(folder).filter((file) => file.endsWith(".json") && !bases.includes(file)).sort()];
const documents = new Map(files.map((file) => [file, JSON.parse(fs.readFileSync(path.join(folder, file), "utf8"))]));
const problems = [];
const problem = (file, text) => problems.push(`${file}: ${text}`);

function withDatabase(run) {
  const db = openDb(":memory:");
  seedDefaultSrdCompendium(db);
  try { return run(db); } finally { db.close(); }
}

// Features are numbered per class ("level_3_feature_7"), and a pick is saved under the number of its feature.
// Two classes with a pick under the same number would overwrite each other's: give one of them its own "id".
for (const [file, document] of documents) {
  const owners = new Map();
  for (const entry of document.classes ?? []) for (const { features = [] } of entry.levels ?? []) for (const feature of features)
    (feature.choices ?? []).forEach((choice, index) => {
      if (["weapon_mastery", "expertise", "feat"].includes(choice.kind)) return;
      const key = `${entry.ruleset} ${choice.id ?? `${feature.id}:choice:${index}`}`, other = owners.get(key);
      if (other && other !== entry.id) problem(file, `classes ${other} and ${entry.id} share the choice "${key}"`);
      owners.set(key, entry.id);
    });
}

// Every file must import on top of what it says it needs, and need no more than that.
for (const file of files) {
  withDatabase((db) => {
    try {
      for (const first of needs[file] ?? []) importNativeCompendiumDocument(db, documents.get(first));
      importNativeCompendiumDocument(db, documents.get(file));
    } catch (error) {
      problem(file, `does not import: ${error.message.split("\n").slice(0, 3).join(" ")}`);
    }
  });
}

const SAVE = /\b(?:must|has to|needs to)\s+(?:\w+\s+){0,3}?(?:make|succeed on)\s+an?\s+(?:Strength|Dexterity|Constitution|Intelligence|Wisdom|Charisma) saving throw/i;
const GROWS = /\bincreases? by \d+d\d+[^.]*\bfor (?:each|every) (?:spell )?slot level above/i;
// A gold value in a material ("a gem worth 50 GP"). Copper and silver are not worth showing.
const COSTS = /\d\+?\s*(?:[egp]\.?p|(?:electrum|gold|platinum)\s+(?:pieces?|coins?))\b/i;
const seen = new Map();
for (const file of files) {
  let noSource = 0;
  for (const { category, entries } of parseNativeCompendiumDocument(documents.get(file))) {
    // The file as it was written against what the importer keeps of it.
    entries.forEach((entry, index) => {
      const lost = lostFields(documents.get(file)[category][index], entry);
      if (lost.length) problem(file, `${category} "${entry.name ?? entry.id}" loses ${lost.length} fields on import: ${lost.slice(0, 3).join(", ")}`);
    });
    for (const entry of entries) {
      const name = `${category} "${entry.name ?? entry.cardName ?? entry.id}"`;
      const key = `${category}/${entry.ruleset}/${entry.id}`;
      const other = seen.get(key);
      if (other) problem(file, `${name} is ${isDeepStrictEqual(other.entry, entry) ? "also" : "different"} in ${other.file}`);
      seen.set(key, { file, entry });
      const text = JSON.stringify(entry);
      if (/\[object Object\]|\{@\w|&#x?[0-9a-f]+;|\\n(?:\\t){2,}/i.test(text)) problem(file, `${name} holds leftovers of a conversion`);
      // An attack's distance is "5ft" or "30/120 ft"; the rest of the sentence belongs in the description.
      for (const { name: action, attack } of category === "monsters" ? Object.values(entry).filter(Array.isArray).flat() : []) {
        if (attack?.reach && !/^\d+ft$/.test(attack.reach)) problem(file, `${name} ${action} has the reach "${attack.reach}"`);
        if (attack?.range && !/^\d+(\/\d+)? ft$/.test(attack.range)) problem(file, `${name} ${action} has the range "${attack.range}"`);
      }
      if (!entry.source && ["spells", "monsters", "items", "feats", "backgrounds"].includes(category)) noSource += 1;
      // "Intelligence, Wisdom, or Charisma is your spellcasting ability (choose when you select this feat)."
      if (category === "feats" && /Intelligence, Wisdom, or Charisma is your spellcasting ability/.test(entry.description) && !entry.mechanics?.spellcastingAbilityFromChoiceId)
        problem(file, `${name} does not let the player choose its spellcasting ability`);
      // Every Artificer subclass has its own spells that are always prepared.
      if (category === "classes" && entry.id === "c_artificer") {
        const lists = new Set(entry.levels.flatMap((level) => level.features ?? []).filter((feature) => feature.preparedSpellProgression).map((feature) => feature.subclass));
        for (const [id, title] of Object.entries(entry.subclasses.options)) if (!lists.has(id)) problem(file, `${name} has no always-prepared spells for ${title}`);
      }
      if (category !== "spells") continue;
      const components = entry.casting?.components;
      if (COSTS.test(components?.material ?? "") && components.costlyMaterial === undefined) problem(file, `${name} does not mark its material as costly`);
      // The mark puts the material in the app's spell list; one worth a copper piece does not belong there.
      if (components?.costlyMaterial && !/\b[egp]\.?p\b|electrum|gold|platinum/i.test(components.material ?? "")) problem(file, `${name} marks a material without a gold value as costly`);
      const description = [entry.description].flat().join("\n").replace(/\s+/g, " ");
      const levels = new Set(entry.rolls?.map((roll) => roll.level));
      if (entry.level > 0 && entry.rolls?.length && GROWS.test(description) && levels.size < 2) problem(file, `${name} has no rolls for higher slots`);
      if (!entry.check && SAVE.test(description)) problem(file, `${name} asks for a saving throw but has no "check"`);
    }
  }
  const known = withoutSource[file] ?? 0;
  if (noSource > known) problem(file, `${noSource} entries without a source, ${known} known`);
}

// All together: nothing lost, and importing again changes nothing.
withDatabase((db) => {
  for (const file of files) importNativeCompendiumDocument(db, documents.get(file));
  for (const file of files) {
    const again = previewNativeCompendiumDocument(db, documents.get(file));
    if (again.changed || again.additions) problem(file, `importing again would change ${again.changed} and add ${again.additions}`);
  }
  const stored = new Map();
  for (const category of new Set([...seen.keys()].map((key) => key.split("/")[0])))
    for (const entry of exportNativeCompendiumBatch(db, category).entries) stored.set(`${category}/${entry.ruleset}/${entry.id}`, entry);
  for (const [key, { file, entry }] of seen) if (!isDeepStrictEqual(stored.get(key), entry)) problem(file, `${key} comes back different`);
});

console.log(`${files.length} files, ${seen.size} entries.`);
for (const line of problems) console.log(`- ${line}`);
console.log(problems.length ? `${problems.length} problems.` : "Nothing wrong.");
process.exitCode = problems.length ? 1 : 0;
