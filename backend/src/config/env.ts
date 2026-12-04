let configLoaded = false;

/**
 * Loads bundled JSON secrets from COZY_APP_CONFIG (mounted from Secret Manager `cozy-app-config`)
 * into process.env without overwriting explicitly provided environment variables.
 */
export function loadAppConfig() {
  if (configLoaded) return;
  configLoaded = true;
  const raw = process.env.COZY_APP_CONFIG?.trim();
  if (!raw) return;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new Error("COZY_APP_CONFIG must be valid JSON");
  }
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === "string" && value.trim() && !process.env[key]?.trim()) {
      process.env[key] = value.trim();
    }
  }
  if (!process.env.HOSTEX_WEBHOOK_BOOTSTRAP_TOKEN?.trim() && process.env.HOSTEX_WEBHOOK_TOKEN?.trim()) {
    process.env.HOSTEX_WEBHOOK_BOOTSTRAP_TOKEN = process.env.HOSTEX_WEBHOOK_TOKEN.trim();
  }
}

export function requiredEnv(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

export function listEnv(name: string) {
  return (process.env[name] ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

export function numberEnv(name: string, fallback: number) {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) ? parsed : fallback;
}
