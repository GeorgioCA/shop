// Content-hashed static asset URLs. Cloudflare and browsers cache aggressively;
// if CSS changes without a hash, nobody sees it.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(here, "../../public");
const hashes = new Map();

export function asset(file) {
  const name = String(file).replace(/^\//, "");
  if (!hashes.has(name)) {
    // Contain the read inside public/: the same discipline db.js applies to SQL
    // identifiers — a future caller must not be able to pass user data here.
    const resolved = path.resolve(PUBLIC_DIR, name);
    if (!resolved.startsWith(PUBLIC_DIR + path.sep) && resolved !== PUBLIC_DIR) {
      hashes.set(name, "blocked");
      return `/${name}?v=blocked`;
    }
    try {
      const buf = fs.readFileSync(resolved);
      hashes.set(name, crypto.createHash("sha256").update(buf).digest("hex").slice(0, 10));
    } catch {
      hashes.set(name, "dev");
    }
  }
  return `/${name}?v=${hashes.get(name)}`;
}

export const publicDir = PUBLIC_DIR;
