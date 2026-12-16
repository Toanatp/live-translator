import { getEnvConfig } from "../_lib/supabase.mjs";

export default function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({ detail: "Method not allowed" });
  }
  const { supabaseUrl, supabaseAnonKey, supabaseServiceKey } = getEnvConfig();
  const enabled = Boolean(supabaseUrl && supabaseAnonKey && supabaseServiceKey);
  return res.status(200).json({
    enabled,
    supabaseUrl: enabled ? supabaseUrl : "",
    supabaseAnonKey: enabled ? supabaseAnonKey : "",
    googleEnabled: enabled,
  });
}
