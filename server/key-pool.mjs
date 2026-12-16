/**
 * Gemini API Key Pool Client & Auto-Failover Manager for Live Translator.
 * Leases healthy encrypted keys per channel ("live" | "text" | "tts") from the
 * Vercel Admin Portal Key Broker, automatically reports 429/quota/invalid errors,
 * and seamlessly switches to fallback keys with zero user interruption.
 */

import { GoogleGenAI } from "@google/genai";
import { resolveApiKey } from "./config-store.mjs";

export function classifyGeminiError(errOrMsg) {
  const raw =
    typeof errOrMsg === "string"
      ? errOrMsg
      : String(errOrMsg?.message || errOrMsg?.reason || errOrMsg || "");
  const low = raw.toLowerCase();
  const status = Number(errOrMsg?.status || errOrMsg?.code || 0);

  // Extract retryDelay seconds if Google included it (e.g. "retry in 42s" or "retryDelay": "45s")
  let retryAfterSeconds = 0;
  const m = raw.match(/retry\s*(?:in|after|delay["']?\s*[:=]\s*["']?)\s*(\d+(?:\.\d+)?)\s*s/i);
  if (m) retryAfterSeconds = Math.ceil(Number(m[1]) || 0) + 5;

  if (
    status === 401 ||
    status === 403 ||
    low.includes("api_key_invalid") ||
    low.includes("api key not valid") ||
    low.includes("api key expired") ||
    low.includes("billing") ||
    low.includes("permission_denied")
  ) {
    return { isKeyError: true, event: "invalid_key", retryAfterSeconds: 0, message: raw.slice(0, 260) };
  }

  if (
    status === 429 ||
    low.includes("429") ||
    low.includes("resource_exhausted") ||
    low.includes("quota") ||
    low.includes("rate limit") ||
    low.includes("too many requests")
  ) {
    const isDaily =
      low.includes("per day") ||
      low.includes("daily") ||
      low.includes("perday") ||
      low.includes("rpd");
    return {
      isKeyError: true,
      event: isDaily ? "daily_quota" : "rate_limit",
      retryAfterSeconds,
      message: raw.slice(0, 260),
    };
  }

  return { isKeyError: false, event: null, retryAfterSeconds: 0, message: raw.slice(0, 260) };
}

export class KeyPoolClient {
  constructor(options = {}) {
    this.portalUrl = String(
      options.portalUrl ?? process.env.ADMIN_PORTAL_URL ?? "https://live-translator-admin.vercel.app"
    )
      .trim()
      .replace(/\/+$/, "");
    this.leaseCache = new Map(); // channel -> { keyId, label, apiKey, source, expiresAt }
    this.aiClients = new Map(); // apiKey -> GoogleGenAI
    this.LEASE_TTL_MS = 5 * 60 * 1000;
  }

  getGenAiClientForKey(apiKey) {
    const key = String(apiKey || "").trim();
    if (!key) return null;
    let client = this.aiClients.get(key);
    if (!client) {
      client = new GoogleGenAI({
        apiKey: key,
        vertexai: false,
        httpOptions: { apiVersion: "v1beta" },
      });
      this.aiClients.set(key, client);
      if (this.aiClients.size > 20) {
        const oldest = this.aiClients.keys().next().value;
        if (oldest) this.aiClients.delete(oldest);
      }
    }
    return client;
  }

  async leaseKey(channel = "live", authToken = "", { excludeKeyIds = [], forceRefresh = false } = {}) {
    const ch = ["live", "text", "tts"].includes(channel) ? channel : "live";
    const excluded = new Set(excludeKeyIds || []);

    if (!forceRefresh) {
      const cached = this.leaseCache.get(ch);
      if (cached && cached.expiresAt > Date.now() && (!cached.keyId || !excluded.has(cached.keyId))) {
        return cached;
      }
    }

    if (this.portalUrl && authToken) {
      try {
        const resp = await fetch(`${this.portalUrl}/api/keys/lease`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${authToken}`,
          },
          body: JSON.stringify({ channel: ch, excludeKeyIds: Array.from(excluded) }),
          signal: AbortSignal.timeout(6000),
        });
        if (resp.ok) {
          const data = await resp.json().catch(() => ({}));
          if (data.ok && data.apiKey) {
            const lease = {
              keyId: data.keyId,
              label: data.label || "Pool Key",
              apiKey: data.apiKey,
              source: "pool",
              expiresAt: Date.now() + this.LEASE_TTL_MS,
            };
            this.leaseCache.set(ch, lease);
            return lease;
          }
        }
      } catch {
        // fallback cleanly to local key when offline or pool not reachable
      }
    }

    const localKey = resolveApiKey();
    if (!localKey) return null;
    const localLease = {
      keyId: null,
      label: "Local Key",
      apiKey: localKey,
      source: "local",
      expiresAt: Date.now() + 60_000,
    };
    return localLease;
  }

  async reportAndFailover(lease, channel, authToken, errOrMsg, excludeKeyIds = []) {
    const ch = ["live", "text", "tts"].includes(channel) ? channel : "live";
    const info = classifyGeminiError(errOrMsg);
    if (!info.isKeyError) return null;

    this.leaseCache.delete(ch);
    const nextExclude = [...new Set([...(excludeKeyIds || []), ...(lease?.keyId ? [lease.keyId] : [])])];

    if (this.portalUrl && authToken && lease?.keyId) {
      try {
        const resp = await fetch(`${this.portalUrl}/api/keys/report`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${authToken}`,
          },
          body: JSON.stringify({
            keyId: lease.keyId,
            channel: ch,
            event: info.event,
            errorMessage: info.message,
            retryAfterSeconds: info.retryAfterSeconds,
            excludeKeyIds: nextExclude,
          }),
          signal: AbortSignal.timeout(6000),
        });
        if (resp.ok) {
          const data = await resp.json().catch(() => ({}));
          if (data.nextKey?.apiKey) {
            const nextLease = {
              keyId: data.nextKey.keyId,
              label: data.nextKey.label || "Fallback Key",
              apiKey: data.nextKey.apiKey,
              source: "pool",
              expiresAt: Date.now() + this.LEASE_TTL_MS,
            };
            this.leaseCache.set(ch, nextLease);
            console.log(`[KeyPool] Failover (${ch}): ${lease.label} -> ${nextLease.label} (${info.event})`);
            return nextLease;
          }
        }
      } catch {
        // ignore report network failure
      }
    }

    return null;
  }

  async withFailover(channel, authToken, fn, { maxSwitches = 3 } = {}) {
    const triedIds = [];
    let lease = await this.leaseKey(channel, authToken, { excludeKeyIds: triedIds });
    if (!lease?.apiKey) {
      throw new Error("Không có Gemini API Key khả dụng.");
    }

    let lastErr = null;
    for (let attempt = 0; attempt <= maxSwitches; attempt += 1) {
      const ai = this.getGenAiClientForKey(lease.apiKey);
      try {
        return await fn(ai, lease);
      } catch (err) {
        lastErr = err;
        const info = classifyGeminiError(err);
        if (!info.isKeyError || !lease.keyId || attempt >= maxSwitches) {
          throw err;
        }
        triedIds.push(lease.keyId);
        const nextLease = await this.reportAndFailover(lease, channel, authToken, err, triedIds);
        if (!nextLease) throw err;
        lease = nextLease;
      }
    }
    throw lastErr || new Error("Gemini request failed");
  }
}
