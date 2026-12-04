import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import express from "express";
import { ExpressAdapter } from "@nestjs/platform-express";
import { WorkerModule } from "./worker.module.js";

async function bootstrap() {
  const server = express();
  server.set("trust proxy", 1);
  server.get("/health", (_req, res) => res.status(200).json({ ok: true }));

  const app = await NestFactory.create(WorkerModule, new ExpressAdapter(server), {
    logger: ["log", "warn", "error"]
  });
  app.enableShutdownHooks();

  const port = Number(process.env.PORT ?? 8080);
  await app.listen(port, "0.0.0.0");
  console.log(`Worker listening on http://0.0.0.0:${port}`);
}

void bootstrap();
