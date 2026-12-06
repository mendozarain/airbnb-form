import type { LaunchOptions } from "playwright";

// Chromium cannot create its own sandbox inside serverless containers (Cloud Run: no user namespaces,
// limited /dev/shm, no GPU), so launch fails unless these flags are set.
const CONTAINER_CHROMIUM_ARGS = [
  "--no-sandbox",
  "--disable-setuid-sandbox",
  "--no-zygote",
  "--disable-gpu",
  "--disable-dev-shm-usage"
];

export function chromiumLaunchOptions(): LaunchOptions {
  const inContainer = Boolean(process.env.K_SERVICE || process.env.CLOUD_RUN_JOB);
  return { headless: true, ...(inContainer ? { args: CONTAINER_CHROMIUM_ARGS } : {}) };
}
