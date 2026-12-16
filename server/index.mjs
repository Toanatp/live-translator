/**
 * Standalone entry point for the Node.js Live Translator backend.
 */

import { createLiveTranslatorServer } from "./server.mjs";
import { getLanUrls, resolveApiKey } from "./config-store.mjs";

const port = Number(process.env.PORT || 8000);
const host = process.env.HOST || "0.0.0.0";

const instance = createLiveTranslatorServer({ port });

instance
  .start(port, host)
  .then(({ port: boundPort }) => {
    const lan = getLanUrls(boundPort);
    console.log(`[Live Translator Node Server] Listening on http://localhost:${boundPort}`);
    if (lan.length) {
      console.log(`[Live Translator Node Server] LAN URLs: ${lan.join(", ")}`);
    }
    console.log(
      `[Live Translator Node Server] Gemini API Key: ${resolveApiKey() ? "configured" : "NOT SET"}`
    );
    console.log(
      `[Live Translator Node Server] Supabase Auth: ${instance.auth?.enabled ? "ENABLED" : "DISABLED"}`
    );
  })
  .catch((err) => {
    console.error("[Live Translator Node Server] Failed to start:", err);
    process.exit(1);
  });

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, async () => {
    await instance.stop();
    process.exit(0);
  });
}
