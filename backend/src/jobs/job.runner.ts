import type { AiReviewService } from "../ai-review/ai-review.service.js";
import type { AutomationService } from "../automation/automation.service.js";
import type { EntrancePassChatService } from "../automation/entrance-pass-chat.service.js";
import type { FirestoreDb } from "../db/firestore.js";
import type { HostexService } from "../hostex/hostex.service.js";
import type { GoogleSessionRecoveryService } from "../settings/google-session-recovery.service.js";
import type { GoogleSessionService } from "../settings/google-session.service.js";
import type { BackgroundJobsService } from "./background-jobs.service.js";
import type { JobMessage } from "./job-names.js";
import type { JobDispatcher } from "./job.dispatcher.js";

const MAX_HOPS = 25;

export type JobRunnerDeps = {
  db: FirestoreDb;
  dispatcher: JobDispatcher;
  background: BackgroundJobsService;
  automation: AutomationService;
  aiReview: AiReviewService;
  chat: EntrancePassChatService;
  hostex: HostexService;
  google: GoogleSessionService;
  googleRecovery: GoogleSessionRecoveryService;
};

export class JobRunner {
  constructor(private readonly deps: JobRunnerDeps) {
    this.deps.dispatcher.registerLocalHandler((message) => this.run(message));
  }

  async run(message: JobMessage) {
    console.log(`[JobRunner] Running ${message.job}`);
    const hop = message.hop ?? 0;

    if (message.backgroundJobId) {
      await this.deps.background.track(message.backgroundJobId, () => this.runAdmin(message));
      return;
    }

    switch (message.job) {
      case "automation.queue": {
        await this.deps.automation.processQueue();
        await this.chainWhile(message, hop, async () => {
          const snap = await this.deps.db.submissions.where("status", "==", "queued").limit(1).get();
          return !snap.empty && (await this.deps.googleRecovery.queueMayRun());
        });
        return;
      }
      case "aiReview.queue": {
        await this.deps.aiReview.processQueue();
        await this.chainWhile(message, hop, async () => {
          const snap = await this.deps.db.submissions
            .where("status", "==", "ai_check_pending")
            .limit(1)
            .get();
          return !snap.empty;
        });
        return;
      }
      case "chat.queue":
        await this.deps.chat.processQueue();
        return;
      case "hostex.webhooks":
        await this.deps.hostex.processWebhookEvents();
        return;
      case "hostex.deliveries":
        await this.deps.hostex.processDeliveryQueue();
        return;
      case "hostex.reconcile": {
        await this.deps.hostex.scheduledReservationSync();
        await this.deps.hostex.processWebhookEvents();
        await this.deps.hostex.processDeliveryQueue();
        await this.deps.chat.processQueue();
        await this.deps.dispatcher.enqueue("aiReview.queue");
        await this.deps.dispatcher.enqueue("automation.queue");
        return;
      }
      case "automation.cleanup":
        await this.deps.automation.cleanup();
        return;
      default:
        console.warn(`[JobRunner] Ignoring unknown job ${String(message.job)}`);
    }
  }

  private async runAdmin(message: JobMessage) {
    switch (message.job) {
      case "admin.googleCheck": {
        const result = await this.deps.google.check();
        if (result.valid) await this.deps.googleRecovery.markResolved();
        return result;
      }
      case "admin.googleRecover": {
        const result = await this.deps.googleRecovery.retry();
        await this.deps.dispatcher.enqueue("automation.queue");
        return result;
      }
      case "admin.hostexSync":
      case "admin.bookingsSync":
        return this.deps.hostex.syncNow();
      default:
        throw new Error(`Unknown admin job ${message.job}`);
    }
  }

  private async chainWhile(message: JobMessage, hop: number, hasMore: () => Promise<boolean>) {
    if (hop >= MAX_HOPS) return;
    if (await hasMore().catch(() => false)) {
      await this.deps.dispatcher.enqueue(message.job, { hop: hop + 1, delaySeconds: 2 });
    }
  }
}
