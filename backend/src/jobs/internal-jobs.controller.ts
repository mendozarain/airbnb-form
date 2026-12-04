import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  Logger,
  Post,
  UnauthorizedException
} from "@nestjs/common";
import { AllowAnonymous } from "@thallesp/nestjs-better-auth";
import { OAuth2Client } from "google-auth-library";
import { timingSafeEqual } from "node:crypto";
import { isJobName, type JobMessage } from "./job-names.js";
import { JobRunner } from "./job.runner.js";

@Controller("internal/jobs")
export class InternalJobsController {
  private readonly logger = new Logger(InternalJobsController.name);
  private readonly authClient = new OAuth2Client();

  constructor(private readonly runner: JobRunner) {}

  @Post()
  @AllowAnonymous()
  @HttpCode(200)
  async execute(
    @Body() body: Partial<JobMessage> | undefined,
    @Headers("authorization") authorization?: string,
    @Headers("x-internal-jobs-secret") sharedSecret?: string
  ) {
    await this.verifyCaller(authorization, sharedSecret);
    if (!body || !isJobName(body.job)) {
      throw new BadRequestException("Valid job name is required");
    }
    await this.runner.run(body as JobMessage);
    return { ok: true };
  }

  private async verifyCaller(authorization?: string, sharedSecret?: string) {
    const expectedSa = process.env.GCP_TASKS_INVOKER_SA?.trim();
    const expectedSecret = process.env.INTERNAL_JOBS_SECRET?.trim();

    if (expectedSecret && sharedSecret) {
      const a = Buffer.from(sharedSecret);
      const b = Buffer.from(expectedSecret);
      if (a.length === b.length && timingSafeEqual(a, b)) return;
    }

    if (!expectedSa) {
      if (process.env.NODE_ENV === "production") {
        throw new UnauthorizedException("Internal jobs invoker is not configured");
      }
      return;
    }

    const match = authorization?.match(/^Bearer\s+(.+)$/i);
    if (!match?.[1]) throw new UnauthorizedException("Missing OIDC token");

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
      const ticket = await this.authClient.verifyIdToken({
        idToken: match[1],
        audience: audiences.length ? audiences : undefined
      });
      const payload = ticket.getPayload();
      if (!payload?.email_verified || payload.email !== expectedSa) {
        this.logger.warn(`Rejected internal job caller: ${payload?.email ?? "unknown"}`);
        throw new UnauthorizedException("Unauthorized internal job caller");
      }
    } catch (error) {
      if (error instanceof UnauthorizedException) throw error;
      this.logger.warn(`OIDC verification failed: ${error instanceof Error ? error.message : String(error)}`);
      throw new UnauthorizedException("Invalid OIDC token");
    }
  }
}
