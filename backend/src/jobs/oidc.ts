import { timingSafeEqual } from "node:crypto";
import { OAuth2Client } from "google-auth-library";
import { unauthorized } from "../common/errors.js";

const authClient = new OAuth2Client();

export async function verifyInternalJobsCaller(authorization?: string, sharedSecret?: string) {
  const expectedSa = process.env.GCP_TASKS_INVOKER_SA?.trim();
  const expectedSecret = process.env.INTERNAL_JOBS_SECRET?.trim();

  if (expectedSecret && sharedSecret) {
    const a = Buffer.from(sharedSecret);
    const b = Buffer.from(expectedSecret);
    if (a.length === b.length && timingSafeEqual(a, b)) return;
  }

  if (!expectedSa) {
    if (process.env.NODE_ENV === "production") {
      throw unauthorized("Internal jobs invoker is not configured");
    }
    return;
  }

  const match = authorization?.match(/^Bearer\s+(.+)$/i);
  if (!match?.[1]) throw unauthorized("Missing OIDC token");

  const audiences = [
    process.env.JOBS_WORKER_URL?.trim(),
    process.env.BROWSER_WORKER_URL?.trim(),
    process.env.PUBLIC_APP_URL?.trim()
  ]
    .filter((v): v is string => Boolean(v))
    .map((v) => {
      try {
        return new URL(v).origin;
      } catch {
        return v;
      }
    });

  try {
    const ticket = await authClient.verifyIdToken({
      idToken: match[1],
      audience: audiences.length ? audiences : undefined
    });
    const payload = ticket.getPayload();
    if (!payload?.email_verified || payload.email !== expectedSa) {
      console.warn(`[InternalJobs] Rejected caller: ${payload?.email ?? "unknown"}`);
      throw unauthorized("Unauthorized internal job caller");
    }
  } catch (error) {
    if (error instanceof Error && error.name === "HttpError") throw error;
    console.warn(`[InternalJobs] OIDC verification failed: ${error instanceof Error ? error.message : String(error)}`);
    throw unauthorized("Invalid OIDC token");
  }
}
