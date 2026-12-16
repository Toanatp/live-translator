import { buildSyncBundle } from "../_lib/kb.mjs";
import { extractBearer, verifyAnyActiveUser } from "../_lib/supabase.mjs";

export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({ detail: "Method not allowed" });
  }
  const auth = await verifyAnyActiveUser(extractBearer(req));
  if (!auth.ok) {
    return res.status(auth.status || 401).json({ code: auth.code, detail: auth.detail });
  }
  const { supabaseAdmin, profile } = auth;
  const defaultBranch = String(profile?.branch || "").trim();
  const hasOverride = String(req.query?.branchOverride || "") === "1" || typeof req.query?.branch === "string";
  const effectiveBranch = hasOverride ? String(req.query?.branch || "").trim() : defaultBranch;
  const sinceVersion = Number(req.query?.sinceVersion || 0);
  const force = String(req.query?.force || "") === "1";

  try {
    const [metaRes, branchItemsRes, branchScensRes, branchUsersRes] = await Promise.all([
      supabaseAdmin.from("kb_sync_meta").select("*").eq("id", "default").limit(1),
      supabaseAdmin.from("kb_items").select("branch").neq("branch", ""),
      supabaseAdmin.from("kb_scenarios").select("branch").neq("branch", ""),
      supabaseAdmin.from("app_users").select("branch").neq("branch", ""),
    ]);
    if (metaRes.error) return res.status(500).json({ detail: metaRes.error.message });
    const meta = metaRes.data && metaRes.data[0] ? metaRes.data[0] : { version: 1 };
    const latestVersion = Number(meta.version || 1);

    const branchSet = new Set();
    if (defaultBranch) branchSet.add(defaultBranch);
    for (const r of branchItemsRes.data || []) if (r.branch) branchSet.add(r.branch);
    for (const r of branchScensRes.data || []) if (r.branch) branchSet.add(r.branch);
    for (const r of branchUsersRes.data || []) if (r.branch) branchSet.add(r.branch);
    const branches = Array.from(branchSet).sort();

    if (!force && sinceVersion > 0 && sinceVersion >= latestVersion) {
      return res.status(200).json({
        ok: true,
        upToDate: true,
        version: latestVersion,
        lastChangeSummary: meta.last_change_summary || "",
        updatedAt: meta.updated_at || null,
        branch: effectiveBranch,
        defaultBranch,
        branches,
        canCustomKb: profile?.canCustomKb !== false,
      });
    }

    const [itemsRes, scensRes] = await Promise.all([
      supabaseAdmin.from("kb_items").select("*").eq("enabled", true),
      supabaseAdmin.from("kb_scenarios").select("*").eq("enabled", true),
    ]);
    if (itemsRes.error) return res.status(500).json({ detail: itemsRes.error.message });
    if (scensRes.error) return res.status(500).json({ detail: scensRes.error.message });

    const scopedItems = (itemsRes.data || []).filter(
      (i) => i.scope === "global" || (effectiveBranch && i.scope === "branch" && i.branch === effectiveBranch)
    );
    const scopedScens = (scensRes.data || []).filter(
      (s) => s.scope === "global" || (effectiveBranch && s.scope === "branch" && s.branch === effectiveBranch)
    );

    const bundle = buildSyncBundle(scopedItems, scopedScens, meta);
    return res.status(200).json({
      ok: true,
      upToDate: false,
      version: latestVersion,
      lastChangeSummary: meta.last_change_summary || "",
      updatedAt: meta.updated_at || null,
      branch: effectiveBranch,
      defaultBranch,
      branches,
      canCustomKb: profile?.canCustomKb !== false,
      bundle,
    });
  } catch (err) {
    console.error("[KB Sync]", err);
    return res.status(500).json({ detail: err.message || "Không thể đồng bộ kho kiến thức." });
  }
}
