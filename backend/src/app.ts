import { Hono, type Context } from "hono";
import { ZodError, type ZodType } from "zod";
import {
  assignInviteBookingSchema,
  createBookingInviteSchema,
  createInviteSchema,
  createManualBookingSchema,
  EMAIL_TEMPLATE_KINDS,
  emailInviteSchema,
  guestSubmissionSchema,
  regenerateInviteSchema,
  retrySubmissionEmailSchema,
  updateInviteSchema,
  updateManualBookingSchema,
  updateSubmissionSchema,
  type EmailTemplate,
  type EmailTemplateKind
} from "@cozy-d-714/shared";
import { createAdminMiddleware, type AppVariables, type TokenVerifier } from "./auth/firebase-auth.js";
import { badRequest, HttpError, notFound, serviceUnavailable, unauthorized } from "./common/errors.js";
import { parseUploadRequest } from "./common/upload.js";
import type { AppContainer } from "./container.js";
import { isJobName, type JobMessage } from "./jobs/job-names.js";
import { verifyInternalJobsCaller } from "./jobs/oidc.js";

const MAX_GOOGLE_STATE_BYTES = 5 * 1024 * 1024;

export function createApp(container: AppContainer, options: { verifyToken?: TokenVerifier } = {}) {
  const app = new Hono<{ Variables: AppVariables }>();

  app.onError((error, c) => {
    if (error instanceof HttpError) {
      return c.json({ message: error.message }, error.status);
    }
    if (error instanceof ZodError) {
      return c.json({ message: error.issues.map((issue) => issue.message).join(", ") || "Invalid request" }, 400);
    }
    console.error("[API] Unhandled error:", error);
    return c.json({ message: error instanceof Error ? error.message : "Internal server error" }, 500);
  });

  // ── Public Health ───────────────────────────────────────────────
  app.get("/api/health", (c) => c.json({ ok: true }));

  // ── Public Entrance Pass PNG (GET + HEAD) ───────────────────────
  app.on("HEAD", "/api/entrance-pass/:token", async (c) => {
    const storageKey = verifyPassTokenOrThrow(container, c.req.param("token"));
    const meta = await container.storage.head(storageKey);
    if (!meta) throw notFound("Entrance pass not found");
    return new Response(null, { status: 200, headers: passImageHeaders(meta.size) });
  });

  app.get("/api/entrance-pass/:token", async (c) => {
    const storageKey = verifyPassTokenOrThrow(container, c.req.param("token"));
    const bytes = await container.storage.getBytes(storageKey);
    if (!bytes) throw notFound("Entrance pass not found");
    return new Response(new Uint8Array(bytes), { status: 200, headers: passImageHeaders(bytes.length) });
  });

  // ── Public Hostex Webhook ───────────────────────────────────────
  app.post("/api/webhooks/hostex", async (c) => {
    const providedSecret = c.req.header("hostex-webhook-secret-token");
    const setupToken = c.req.query("setup");
    const body = await readJsonObject(c);
    const auth = await container.hostex.authenticateWebhook(providedSecret, setupToken);
    if (auth === "unconfigured") throw serviceUnavailable("Hostex webhook is not configured");
    if (auth === "invalid") throw unauthorized("Invalid webhook secret");
    return c.json(await container.hostex.enqueueWebhook(body), 200);
  });

  // ── Public Guest Registration Invites ───────────────────────────
  app.get("/api/invites/:token", async (c) => c.json(await container.invites.getPublic(c.req.param("token"))));

  app.post("/api/invites/:token/files/presign", async (c) => {
    const body = await readJson(c);
    return c.json(await container.invites.presignUpload(c.req.param("token"), parseUploadRequest(body)));
  });

  app.post("/api/invites/:token/submission", async (c) => {
    const body = await parseBody(c, guestSubmissionSchema);
    return c.json(await container.invites.submit(c.req.param("token"), body));
  });

  // ── Internal Cloud Tasks / Scheduler Endpoint ───────────────────
  app.post("/internal/jobs", async (c) => {
    await verifyInternalJobsCaller(c.req.header("authorization"), c.req.header("x-internal-jobs-secret"));
    const body = (await readJsonObject(c)) as Partial<JobMessage>;
    if (!body || !isJobName(body.job)) throw badRequest("Valid job name is required");
    await container.jobRunner.run(body as JobMessage);
    return c.json({ ok: true }, 200);
  });

  // ── Admin Routes (Firebase Auth Bearer Token) ───────────────────
  const admin = new Hono<{ Variables: AppVariables }>();
  admin.use("*", createAdminMiddleware(options.verifyToken));

  admin.get("/me", (c) => c.json({ admin: c.get("admin") }));

  // Background Jobs
  admin.get("/jobs/:id", async (c) => c.json(await container.background.get(c.req.param("id"))));

  // Invites
  admin.post("/invites", async (c) => {
    const body = await parseBody(c, createInviteSchema);
    return c.json(await container.invites.create(body));
  });
  admin.get("/invites", async (c) => c.json(await container.invites.list()));
  admin.delete("/invites/:id", async (c) => c.json(await container.invites.remove(c.req.param("id"))));
  admin.post("/invites/booking/:bookingId", async (c) => {
    const body = await parseBody(c, createBookingInviteSchema);
    return c.json(await container.invites.createForBooking(c.req.param("bookingId"), body, c.get("admin")));
  });
  admin.patch("/invites/:id", async (c) => {
    const body = await parseBody(c, updateInviteSchema);
    return c.json(await container.invites.update(c.req.param("id"), body, c.get("admin")));
  });
  admin.post("/invites/:id/regenerate", async (c) => {
    const body = await parseBody(c, regenerateInviteSchema);
    return c.json(await container.invites.regenerate(c.req.param("id"), body, c.get("admin")));
  });
  admin.patch("/invites/:id/booking", async (c) => {
    const body = await parseBody(c, assignInviteBookingSchema);
    return c.json(await container.invites.assignBooking(c.req.param("id"), body.bookingId, c.get("admin")));
  });

  // Bookings
  admin.get("/bookings", async (c) =>
    c.json(
      await container.bookings.list({
        start: c.req.query("start"),
        end: c.req.query("end"),
        status: c.req.query("status"),
        query: c.req.query("query")
      })
    )
  );
  admin.post("/bookings", async (c) => {
    const body = await parseBody(c, createManualBookingSchema);
    return c.json(await container.bookings.createManual(body, c.get("admin")));
  });
  admin.get("/bookings/uncategorized/list", async (c) => c.json(await container.bookings.uncategorized()));
  admin.get("/bookings/:id", async (c) => c.json(await container.bookings.get(c.req.param("id"))));
  admin.patch("/bookings/:id", async (c) => {
    const body = await parseBody(c, updateManualBookingSchema);
    return c.json(await container.bookings.updateManual(c.req.param("id"), body, c.get("admin")));
  });
  admin.delete("/bookings/:id", async (c) =>
    c.json(await container.bookings.removeManual(c.req.param("id"), c.get("admin")))
  );
  admin.post("/bookings/sync", async (c) => c.json(await container.background.start("admin.bookingsSync")));
  admin.post("/bookings/:id/invites", async (c) => {
    const body = await parseBody(c, createBookingInviteSchema);
    return c.json(await container.invites.createForBooking(c.req.param("id"), body, c.get("admin")));
  });
  admin.post("/bookings/invites/:inviteId/send", async (c) => {
    const body = (await readJsonObject(c)) as { allowUnknownDuplicate?: unknown };
    return c.json(
      await container.bookings.sendInvite(
        c.req.param("inviteId"),
        body.allowUnknownDuplicate === true,
        c.get("admin")
      )
    );
  });
  admin.post("/bookings/invites/:inviteId/email", async (c) => {
    const body = await parseBody(c, emailInviteSchema);
    return c.json(await container.bookings.emailInvite(c.req.param("inviteId"), body.email, c.get("admin")));
  });
  admin.post("/bookings/invites/:inviteId/reconcile", async (c) =>
    c.json(await container.bookings.reconcileInvite(c.req.param("inviteId"), c.get("admin")))
  );

  // Hostex Admin
  admin.get("/hostex/status", async (c) => c.json(await container.hostex.status()));
  admin.post("/hostex/sync", async (c) => c.json(await container.background.start("admin.hostexSync")));
  admin.post("/hostex/invites/:id/send", async (c) => {
    const body = (await readJsonObject(c)) as { allowUnknownDuplicate?: unknown };
    return c.json(await container.hostex.sendNow(c.req.param("id"), body.allowUnknownDuplicate === true));
  });
  admin.post("/hostex/invites/:id/reconcile", async (c) =>
    c.json(await container.hostex.reconcileInvite(c.req.param("id")))
  );

  // Submissions
  admin.get("/submissions", async (c) => c.json(await container.submissions.list(c.req.query("status"))));
  admin.get("/submissions/:id", async (c) => c.json(await container.submissions.get(c.req.param("id"))));
  admin.post("/submissions/:id/confirm", async (c) =>
    c.json(await container.submissions.confirm(c.req.param("id")))
  );
  admin.post("/submissions/:id/ai-review/approve", async (c) =>
    c.json(await container.aiReview.approveAndQueue(c.req.param("id"), c.get("admin")))
  );
  admin.post("/submissions/:id/ai-review/retry", async (c) =>
    c.json(await container.aiReview.retry(c.req.param("id"), c.get("admin")))
  );
  admin.post("/submissions/:id/ai-review/notify", async (c) =>
    c.json(await container.aiReview.retryNotification(c.req.param("id"), c.get("admin")))
  );
  admin.post("/submissions/:id/retry-email", async (c) => {
    const body = await parseBody(c, retrySubmissionEmailSchema);
    return c.json(await container.automation.retryEmail(c.req.param("id"), body, c.get("admin")));
  });
  admin.post("/submissions/:id/chat-deliveries/:deliveryId/retry", async (c) =>
    c.json(await container.chat.retry(c.req.param("id"), c.req.param("deliveryId")))
  );
  admin.post("/submissions/:id/chat-deliveries/:deliveryId/reconcile", async (c) =>
    c.json(await container.chat.reconcile(c.req.param("id"), c.req.param("deliveryId")))
  );
  admin.post("/submissions/:id/files/presign", async (c) => {
    const body = await readJson(c);
    return c.json(await container.submissions.presignEditUpload(c.req.param("id"), parseUploadRequest(body)));
  });
  admin.patch("/submissions/:id", async (c) => {
    const body = await parseBody(c, updateSubmissionSchema);
    return c.json(await container.submissions.update(c.req.param("id"), body, c.get("admin")));
  });
  admin.post("/submissions/:id/reject", async (c) =>
    c.json(await container.submissions.reject(c.req.param("id")))
  );
  admin.post("/submissions/:id/reset-submitting", async (c) =>
    c.json(await container.submissions.reset(c.req.param("id")))
  );
  admin.delete("/submissions/:id", async (c) =>
    c.json(await container.submissions.remove(c.req.param("id")))
  );

  // Settings
  admin.get("/settings/status", async (c) => c.json(await container.settings.status()));
  admin.post("/settings/auto-queue", async (c) => {
    const body = (await readJsonObject(c)) as { enabled?: unknown };
    if (typeof body.enabled !== "boolean") throw badRequest("Auto queue setting must be true or false");
    return c.json(await container.settings.setAutoQueue(body.enabled));
  });
  admin.post("/settings/ai-id-check", async (c) => {
    const body = (await readJsonObject(c)) as { enabled?: unknown; reviewEmail?: unknown };
    if (typeof body.enabled !== "boolean" || typeof body.reviewEmail !== "string") {
      throw badRequest("AI ID check setting and review email are required");
    }
    return c.json(await container.settings.setAiIdCheck(body.enabled, body.reviewEmail));
  });
  admin.get("/settings/email-template", async (c) =>
    c.json({ template: await container.settings.getEmailTemplate() })
  );
  admin.get("/settings/email-templates", async (c) =>
    c.json({ templates: await container.settings.getEmailTemplates() })
  );
  admin.post("/settings/email-template", async (c) => {
    const body = (await readJson(c)) as EmailTemplate;
    return c.json({ template: await container.settings.saveEmailTemplate(body) });
  });
  admin.post("/settings/email-templates/:kind", async (c) => {
    const rawKind = c.req.param("kind");
    if (!EMAIL_TEMPLATE_KINDS.includes(rawKind as EmailTemplateKind)) {
      throw badRequest("Unknown email template kind");
    }
    const body = (await readJson(c)) as EmailTemplate;
    return c.json({
      template: await container.settings.saveEmailTemplateForKind(rawKind as EmailTemplateKind, body)
    });
  });
  admin.post("/settings/google-session/upload", async (c) => {
    const form = await c.req.parseBody();
    const file = form.storageState;
    if (!(file instanceof File)) throw badRequest("Storage-state file is required");
    if (file.size > MAX_GOOGLE_STATE_BYTES) throw badRequest("Storage-state file is too large");
    let parsed: unknown;
    try {
      parsed = JSON.parse(await file.text());
    } catch {
      throw badRequest("Upload valid Playwright storage-state JSON");
    }
    return c.json(await container.google.saveUpload(parsed));
  });
  admin.post("/settings/google-session/check", async (c) =>
    c.json(await container.background.start("admin.googleCheck"))
  );
  admin.post("/settings/google-session/auto-recovery", async (c) => {
    const body = (await readJsonObject(c)) as { enabled?: unknown };
    if (typeof body.enabled !== "boolean") {
      throw badRequest("Automatic recovery setting must be true or false");
    }
    return c.json(await container.googleRecovery.setEnabled(body.enabled));
  });
  admin.post("/settings/google-session/recover", async (c) =>
    c.json(await container.background.start("admin.googleRecover"))
  );

  app.route("/api/admin", admin);
  return app;
}

function verifyPassTokenOrThrow(container: AppContainer, token: string) {
  try {
    return container.passImages.verifyToken(token);
  } catch {
    throw notFound("Entrance pass not found");
  }
}

function passImageHeaders(contentLength: number): HeadersInit {
  return {
    "Content-Type": "image/png",
    "Content-Length": String(contentLength),
    "Content-Disposition": 'inline; filename="matina-enclaves-entrance-pass.png"',
    "Cache-Control": "private, max-age=86400",
    "X-Content-Type-Options": "nosniff"
  };
}

async function readJson(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return {};
  }
}

async function readJsonObject(c: Context): Promise<Record<string, unknown>> {
  const val = await readJson(c);
  return val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : {};
}

async function parseBody<T>(c: Context, schema: ZodType<T>): Promise<T> {
  const body = await readJson(c);
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw badRequest(parsed.error.issues.map((issue) => issue.message).join(", ") || "Invalid request");
  }
  return parsed.data;
}
