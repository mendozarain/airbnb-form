import { AiReviewService } from "./ai-review/ai-review.service.js";
import { AuditService } from "./audit/audit.service.js";
import { AutomationService } from "./automation/automation.service.js";
import { EmailService } from "./automation/email.service.js";
import { EntrancePassChatService } from "./automation/entrance-pass-chat.service.js";
import { GoogleFormRunner } from "./automation/google-form.runner.js";
import { PassImageService } from "./automation/pass-image.service.js";
import { BookingsService } from "./bookings/bookings.service.js";
import { FirestoreDb } from "./db/firestore.js";
import { HostexClient } from "./hostex/hostex.client.js";
import { HostexService } from "./hostex/hostex.service.js";
import { InvitesService } from "./invites/invites.service.js";
import { BackgroundJobsService } from "./jobs/background-jobs.service.js";
import { JobDispatcher } from "./jobs/job.dispatcher.js";
import { JobRunner } from "./jobs/job.runner.js";
import { BrowserUseClient } from "./settings/browser-use.client.js";
import { GoogleSessionRecoveryService } from "./settings/google-session-recovery.service.js";
import { GoogleSessionService } from "./settings/google-session.service.js";
import { SettingsService } from "./settings/settings.service.js";
import { StorageService } from "./storage/storage.service.js";
import { SubmissionsService } from "./submissions/submissions.service.js";

export type AppContainer = ReturnType<typeof createContainer>;

export function createContainer(overrides: { db?: FirestoreDb; storage?: StorageService } = {}) {
  const db = overrides.db ?? new FirestoreDb();
  const storage = overrides.storage ?? new StorageService();
  const dispatcher = new JobDispatcher();
  const background = new BackgroundJobsService(db, dispatcher);
  const audit = new AuditService(db);
  const email = new EmailService();
  const passImages = new PassImageService();
  const hostexClient = new HostexClient();
  const browserUse = new BrowserUseClient();
  const google = new GoogleSessionService(storage, db);
  const googleRecovery = new GoogleSessionRecoveryService(db, browserUse, google, email, dispatcher);
  const settings = new SettingsService(db, google, email, googleRecovery);
  const chat = new EntrancePassChatService(db, hostexClient, dispatcher);
  const formRunner = new GoogleFormRunner(storage, google);
  const automation = new AutomationService(
    db,
    storage,
    formRunner,
    settings,
    email,
    passImages,
    googleRecovery,
    chat,
    audit
  );
  const aiReview = new AiReviewService(db, storage, settings, email, audit, dispatcher);
  const hostex = new HostexService(db, hostexClient, dispatcher);
  const invites = new InvitesService(db, storage, audit, settings, dispatcher);
  const bookings = new BookingsService(db, hostexClient, audit, email);
  const submissions = new SubmissionsService(db, storage, audit, settings, dispatcher, passImages);
  const jobRunner = new JobRunner({
    db,
    dispatcher,
    background,
    automation,
    aiReview,
    chat,
    hostex,
    google,
    googleRecovery
  });

  return {
    db,
    storage,
    dispatcher,
    background,
    audit,
    email,
    passImages,
    hostexClient,
    google,
    googleRecovery,
    settings,
    chat,
    automation,
    aiReview,
    hostex,
    invites,
    bookings,
    submissions,
    jobRunner
  };
}
