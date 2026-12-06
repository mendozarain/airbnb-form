import { getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import type { MiddlewareHandler } from "hono";
import { forbidden, unauthorized } from "../common/errors.js";
import { listEnv } from "../config/env.js";

export type AdminUser = {
  id: string;
  email: string;
  name: string;
};

export type AppVariables = {
  admin: AdminUser;
};

export function ensureFirebaseApp() {
  if (!getApps().length) {
    initializeApp({
      projectId: process.env.GOOGLE_CLOUD_PROJECT || process.env.GCP_VERTEX_PROJECT || "cozy-d714"
    });
  }
  return getApps()[0];
}

export type TokenVerifier = (token: string) => Promise<{
  uid: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  admin?: boolean;
}>;

export function createAdminMiddleware(verifier?: TokenVerifier): MiddlewareHandler<{ Variables: AppVariables }> {
  const verify: TokenVerifier =
    verifier ??
    (async (token) => {
      ensureFirebaseApp();
      const decoded = await getAuth().verifyIdToken(token);
      return {
        uid: decoded.uid,
        email: decoded.email,
        email_verified: decoded.email_verified,
        name: typeof decoded.name === "string" ? decoded.name : undefined,
        admin: decoded.admin === true
      };
    });

  return async (c, next) => {
    const header = c.req.header("authorization");
    const match = header?.match(/^Bearer\s+(.+)$/i);
    if (!match?.[1]) throw unauthorized("Sign in required");

    let decoded: Awaited<ReturnType<TokenVerifier>>;
    try {
      decoded = await verify(match[1]);
    } catch {
      throw unauthorized("Invalid or expired session");
    }

    const email = decoded.email?.trim().toLowerCase() ?? "";
    const allowlist = listEnv("ADMIN_EMAILS").map((value) => value.toLowerCase());
    const allowed = decoded.admin === true || (Boolean(email) && decoded.email_verified !== false && allowlist.includes(email));
    if (!allowed) {
      throw forbidden("This account is not authorized to access Cozy D-714 admin");
    }

    c.set("admin", {
      id: decoded.uid,
      email: decoded.email ?? "",
      name: decoded.name || decoded.email || "Admin"
    });
    await next();
  };
}
