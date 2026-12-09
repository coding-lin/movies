import path from "node:path";

/**
 * Runtime cache locations. Everything lives under `.local/`, which is ignored by
 * git, so a fresh clone starts with an empty cache and the maintenance sweep has
 * nothing to guess about.
 */
const LOCAL_DIR = path.resolve(process.cwd(), ".local");

export const THUMB_DIR = path.join(LOCAL_DIR, "thumbs");
export const TRANSCODE_DIR = path.join(LOCAL_DIR, "transcoded");
