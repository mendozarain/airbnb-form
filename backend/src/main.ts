import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { loadAppConfig } from "./config/env.js";
import { createContainer } from "./container.js";

loadAppConfig();

const container = createContainer();
const app = createApp(container);
const port = Number(process.env.PORT ?? 3001);

serve({ fetch: app.fetch, port }, (info) => {
  console.log(`[cozy-api] listening on :${info.port}`);
});
