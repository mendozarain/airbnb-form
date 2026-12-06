import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { badRequest, HttpError } from "./common/errors.js";
import { loadAppConfig } from "./config/env.js";
import { createContainer } from "./container.js";
import { isJobName, type JobMessage } from "./jobs/job-names.js";
import { verifyInternalJobsCaller } from "./jobs/oidc.js";

loadAppConfig();

const container = createContainer();
const app = new Hono();

app.onError((error, c) => {
  if (error instanceof HttpError) return c.json({ message: error.message }, error.status);
  console.error("[cozy-browser-worker] Unhandled error:", error);
  return c.json({ message: error instanceof Error ? error.message : "Internal server error" }, 500);
});

app.get("/health", (c) => c.json({ ok: true }));

app.post("/internal/jobs", async (c) => {
  await verifyInternalJobsCaller(c.req.header("authorization"), c.req.header("x-internal-jobs-secret"));
  const body = (await c.req.json().catch(() => ({}))) as Partial<JobMessage>;
  if (!body || !isJobName(body.job)) throw badRequest("Valid job name is required");
  await container.jobRunner.run(body as JobMessage);
  return c.json({ ok: true }, 200);
});

const port = Number(process.env.PORT ?? 8080);
serve({ fetch: app.fetch, port }, (info) => {
  console.log(`[cozy-browser-worker] listening on :${info.port}`);
});
