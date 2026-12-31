# Compendium files

Import these in Beholden under the admin's compendium page.

## Order

1. `WotC_2024_only.json` for 5.5e, `WotC_5e_Combined.json` for 5e, or both. The two do not clash: every entry belongs to one edition.
2. The other files, in any order.

Two of them only import after `WotC_2024_only.json`:

- `5e_spells_to_5.5e.json`: 5e spells made usable in 5.5e. Needs its Artificer spell list.
- `TA - Monsters.json`: needs its spell Otto's Irresistible Dance.

Importing a file again changes only the entries that differ. When two files hold the same entry, the last one imported wins.

## Check

```
node compendium/check.mjs
```

Run this from the folder that holds both `compendium` and `beholden` after changing a file. It imports everything into an empty database in memory, never into your own, and lists what is wrong. `import-order.json` tells it which files need another one first, and how many entries are known to have no source.
