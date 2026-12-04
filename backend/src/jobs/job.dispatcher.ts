import { CloudTasksClient } from "@google-cloud/tasks";
import { Injectable, Logger } from "@nestjs/common";
import { isBrowserJob, type JobMessage, type JobName } from "./job-names.js";

type LocalHandler = (message: JobMessage) => Promise<void>;

// Cloud Tasks allows scheduling up to 30 days in advance.
const MAX_TASK_DELAY_SECONDS = 30 * 24 * 3600 - 60;

export type EnqueueOptions = Omit<JobMessage, "job"> & { delaySeconds?: number };

// Sends a job to Google Cloud Tasks when GCP_TASKS_PROJECT is configured. Without it (local development)
// the job runs in-process shortly after. Never throws: a lost wake-up is recovered by scheduled reconcile.
@Injectable()
export class JobDispatcher {
  private readonly logger = new Logger(JobDispatcher.name);
  private localHandler?: LocalHandler;
  private tasks?: CloudTasksClient;

  registerLocalHandler(handler: LocalHandler) {
    this.localHandler = handler;
  }

  async enqueue(job: JobName, options: EnqueueOptions = {}) {
    const { delaySeconds = 0, ...rest } = options;
    const message: JobMessage = { job, ...rest };
    try {
      const target = this.targetFor(job);
      if (!target) {
        this.runLocally(message, delaySeconds);
        return;
      }
      const clampedDelay = Math.min(Math.max(Math.round(delaySeconds), 0), MAX_TASK_DELAY_SECONDS);
      const url = `${target.workerUrl}/internal/jobs`;
      const audience = new URL(target.workerUrl).origin;
      const body = Buffer.from(JSON.stringify(message)).toString("base64");

      await this.tasksClient().createTask({
        parent: target.queuePath,
        task: {
          httpRequest: {
            httpMethod: "POST",
            url,
            headers: { "Content-Type": "application/json" },
            body,
            ...(target.invokerServiceAccount
              ? {
                  oidcToken: {
                    serviceAccountEmail: target.invokerServiceAccount,
                    audience
                  }
                }
              : {})
          },
          ...(clampedDelay > 0
            ? { scheduleTime: { seconds: Math.floor(Date.now() / 1000) + clampedDelay } }
            : {})
        }
      });
    } catch (error) {
      this.logger.error(`Could not enqueue ${job}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // Wakes a job at a specific future time using Cloud Tasks scheduleTime (up to 30 days).
  async wakeAt(job: JobName, at: Date) {
    const delaySeconds = Math.max(0, Math.ceil((at.getTime() - Date.now()) / 1000));
    await this.enqueue(job, { delaySeconds });
  }

  private runLocally(message: JobMessage, delaySeconds: number) {
    const handler = this.localHandler;
    if (!handler) return;
    const timer = setTimeout(() => {
      handler(message).catch((error) =>
        this.logger.error(`${message.job} failed: ${error instanceof Error ? error.message : String(error)}`)
      );
    }, Math.max(delaySeconds, 0) * 1000);
    timer.unref?.();
  }

  private targetFor(job: JobName) {
    const project = process.env.GCP_TASKS_PROJECT?.trim();
    const location = process.env.GCP_TASKS_LOCATION?.trim();
    if (!project || !location) return null;

    const browser = isBrowserJob(job);
    const queue = (browser ? process.env.GCP_BROWSER_QUEUE : process.env.GCP_JOBS_QUEUE)?.trim();
    const workerUrl = (browser ? process.env.BROWSER_WORKER_URL : process.env.JOBS_WORKER_URL)
      ?.trim()
      .replace(/\/+$/, "");
    if (!queue || !workerUrl) return null;

    return {
      queuePath: `projects/${project}/locations/${location}/queues/${queue}`,
      workerUrl,
      invokerServiceAccount: process.env.GCP_TASKS_INVOKER_SA?.trim() || undefined
    };
  }

  private tasksClient() {
    return (this.tasks ??= new CloudTasksClient());
  }
}
