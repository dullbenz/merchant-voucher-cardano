// TEST-ONLY Steel Draw API v1 fixtures (see README.md). Synthetic data for
// building and testing against the wire contract before the real service
// exists. Not chain evidence; never serve these from a production build.
//
// Node-only loader (reads the JSON files from disk). A bundler can import
// the files under v1/ directly instead.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const FIXTURE_DIR = join(here, "v1");

/** Non-endpoint data files in v1/ (not HTTP fixtures). */
export const DATA_FILES = ["state-transitions"];

/**
 * Preprod slot <-> time, the single helper every fixture date is derived
 * from. Preprod's system start is 1654041600 (2022-06-01T00:00:00Z); its
 * Byron era is 4 epochs of 21600 slots at 20 s (86400 slots, 1 728 000 s);
 * from slot 86400 (2022-06-21T00:00:00Z) slots are 1 s. This equals
 * SLOT_CONFIG_NETWORK.preprod in the pinned Mesh 2.0.1 (zeroTime
 * 1655769600000, zeroSlot 86400, slotLength 1000); the test checks that.
 * Only the post-Byron range is used by these fixtures.
 */
export const PREPROD_TIME = {
  systemStart: 1654041600,
  byronSlots: 86400,
  byronSlotSeconds: 20,
  shelleyStart: 1655769600,
};

export function slotToPosix(slot) {
  const s = Number(slot);
  if (!Number.isSafeInteger(s) || s < 0) throw new Error(`bad slot ${slot}`);
  if (s < PREPROD_TIME.byronSlots) return PREPROD_TIME.systemStart + s * PREPROD_TIME.byronSlotSeconds;
  return PREPROD_TIME.shelleyStart + (s - PREPROD_TIME.byronSlots);
}

export function posixToSlot(posix) {
  if (!Number.isSafeInteger(posix) || posix < PREPROD_TIME.shelleyStart) {
    throw new Error(`posix ${posix} is before the post-Byron range`);
  }
  return posix - PREPROD_TIME.shelleyStart + PREPROD_TIME.byronSlots;
}

/** ISO-8601 UTC without milliseconds, e.g. 2026-12-13T13:15:00Z. */
export function posixToIso(posix) {
  return new Date(posix * 1000).toISOString().replace(".000Z", "Z");
}

export function isoToPosix(iso) {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms) || ms % 1000 !== 0) throw new Error(`bad ISO time ${iso}`);
  return ms / 1000;
}

export const slotToIso = (slot) => posixToIso(slotToPosix(slot));
export const isoToSlot = (iso) => String(posixToSlot(isoToPosix(iso)));

/** Every fixture name (file name without .json), sorted. */
export function fixtureNames() {
  return readdirSync(FIXTURE_DIR)
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.slice(0, -".json".length))
    .filter((n) => !DATA_FILES.includes(n))
    .sort();
}

/** Load one fixture (or a data file such as "state-transitions") by name. */
export function loadFixture(name) {
  if (!/^[a-z0-9][a-z0-9.-]*$/.test(name)) throw new Error(`bad fixture name ${name}`);
  return JSON.parse(readFileSync(join(FIXTURE_DIR, `${name}.json`), "utf8"));
}

/** [{name, method, route, path, status}] for every HTTP fixture. */
export const fixtures = fixtureNames().map((name) => {
  const f = loadFixture(name);
  return { name, method: f.method, route: f.route, path: f.path, status: f.status };
});
