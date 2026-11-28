// `lk sync` turning settings on in .lanekeeper/config.yml. Decided from the parsed file (not a regex over its
// text, where a rule override's `enabled: true` would look like sync's) and written with yaml's document API, so
// comments and flow style survive.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Document, isMap, isScalar, parseDocument } from "yaml";

/**
 * Sets `sync.<key>: true` in a config document, keeping its comments and style (block or flow). False when
 * `sync` is something other than a mapping, which is left to the user rather than risk breaking it.
 */
function setSyncFlag(doc: Document, key: "enabled" | "hashedSymbols"): boolean {
  const sync = doc.get("sync", true);
  if (sync === undefined || (isScalar(sync) && sync.value === null)) {
    doc.set("sync", doc.createNode({ [key]: true }));
    return true;
  }
  if (!isMap(sync)) return false;
  sync.set(key, true);
  return true;
}

/** .lanekeeper/config.yml as a YAML document, or null when it is missing or doesn't parse. */
function configDocument(root: string): { file: string; doc: Document } | null {
  const file = join(root, ".lanekeeper", "config.yml");
  if (!existsSync(file)) return null;
  const doc = parseDocument(readFileSync(file, "utf8"));
  return doc.errors.length ? null : { file, doc };
}

/** Turns `sync.hashedSymbols` on in .lanekeeper/config.yml; says what it did. */
export function hashedInConfig(root: string): string {
  const byHand = "Set sync.hashedSymbols: true in .lanekeeper/config.yml and commit it with the key.";
  const config = configDocument(root);
  if (!config)
    return existsSync(join(root, ".lanekeeper", "config.yml")) ? byHand : `${byHand} (Run lk init first.)`;
  if (config.doc.getIn(["sync", "hashedSymbols"]) === true) return "";
  if (!setSyncFlag(config.doc, "hashedSymbols")) return byHand;
  writeFileSync(config.file, config.doc.toString());
  return "Turned on sync.hashedSymbols in .lanekeeper/config.yml: commit it with the key.";
}

/** Turns `sync.enabled` on in .lanekeeper/config.yml when the file doesn't decide yet; says what it did. */
export function enableInConfig(root: string): string {
  const byHand = "Set sync.enabled: true in .lanekeeper/config.yml to start syncing.";
  const config = configDocument(root);
  if (!config)
    return existsSync(join(root, ".lanekeeper", "config.yml"))
      ? byHand
      : "Set sync.enabled: true in .lanekeeper/config.yml (run lk init first).";
  const enabled = config.doc.getIn(["sync", "enabled"]);
  if (enabled === true) return "";
  // The file already decides (sync.enabled: false): that's the team's call, not this command's.
  if (enabled !== undefined || !setSyncFlag(config.doc, "enabled")) return byHand;
  writeFileSync(config.file, config.doc.toString());
  return "Turned on sync.enabled in .lanekeeper/config.yml: commit it so teammates sync too.";
}
