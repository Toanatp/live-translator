/**
 * Syncs app/static/ into mobile/www/ preserving the exact `/static/...` URL structure
 * so Capacitor serves index.html, dual.html, CSS, JS, AudioWorklets, and voice previews
 * identically to the Desktop / Web version with zero UI changes.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const srcStatic = path.join(rootDir, "app", "static");
const destWww = path.join(rootDir, "mobile", "www");
const destStatic = path.join(destWww, "static");

fs.rmSync(destWww, { recursive: true, force: true });
fs.mkdirSync(destStatic, { recursive: true });

fs.cpSync(srcStatic, destStatic, { recursive: true });

for (const htmlFile of ["index.html", "dual.html", "caption.html"]) {
  const src = path.join(srcStatic, htmlFile);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(destWww, htmlFile));
  }
}

console.log(`[mobile:sync] Synced ${srcStatic} -> ${destWww}`);
