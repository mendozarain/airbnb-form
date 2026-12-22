import { randomUUID } from "node:crypto";
import {
  BUILDING_CODES,
  PURPOSES,
  type BuildingCode,
  type Purpose,
  type SubmissionStatus
} from "@cozy-d-714/shared";
import type { AuditActor, AuditService } from "../audit/audit.service.js";
import { conflict, notFound } from "../common/errors.js";
import type { FirestoreDb } from "../db/firestore.js";
import type { SettingsService } from "../settings/settings.service.js";
import type { GoogleSessionRecoveryService } from "../settings/google-session-recovery.service.js";
import type { StorageService } from "../storage/storage.service.js";
import type { EntrancePassChatService } from "./entrance-pass-chat.service.js";
import type { EmailService } from "./email.service.js";
import {
  type GoogleFormRunner,
  isFormFailureScreenshotKey,
  type GoogleFormFile,
  type GoogleFormSubmission
} from "./google-form.runner.js";
import type { PassImageService } from "./pass-image.service.js";

const FORM_FAILURE_SCREENSHOT_RETENTION_MS = 7 * 86_400_000;

const EMAIL_SENDABLE_STATUSES: SubmissionStatus[] = [
  "submitted_email_failed",
  "submitted_email_sent"
];

export class AutomationService {
  private processing = false;
  private cleaning = false;

  constructor(
    private readonly db: FirestoreDb,
    private readonly storage: StorageService,
    private readonly runner: GoogleFormRunner,
    private readonly settings: SettingsService,
    private readonly email: EmailService,
    private readonly passImages: PassImageService,
    private readonly googleRecovery: GoogleSessionRecoveryService,
    private readonly chat: EntrancePassChatService,
    private readonly audit?: AuditService
  ) {}

  async processQueue() {
    if (this.processing) return;
    this.processing = true;
    try {
      await this.googleRecovery.maintain().catch(() => undefined);
      if (!(await this.googleRecovery.queueMayRun())) return;

      const snap = await this.db.submissions.where("status", "==", "queued").get();
      const next = snap.docs
        .map((doc) => doc.data())
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
      if (!next) return;

      const ref = this.db.submissions.doc(next.id);
      const claimed = await this.db.firestore.runTransaction(async (tx) => {
        const fresh = (await tx.get(ref)).data();
        if (!fresh || fresh.status !== "queued") return false;
        tx.update(ref, { status: "submitting", updatedAt: new Date().toISOString() });
        return true;
      });
      if (claimed) await this.run(next.id);
    } finally {
      this.processing = false;
    }
  }

  async cleanup() {
    if (this.cleaning) return;
    this.cleaning = true;
    try {
      await this.cleanupExpiredIdsAndScreenshots();
      await this.cleanupExpiredFormFailureScreenshots();
      await this.cleanupOrphanUploads();
    } finally {
      this.cleaning = false;
    }
  }

  async retryEmail(
    submissionId: string,
    options?: { guestEmail?: string },
    actor?: AuditActor
  ) {
    const requestedEmail = options?.guestEmail?.trim();
    const ref = this.db.submissions.doc(submissionId);
    const { submission, run, previousEmail, emailChanged } = await this.db.firestore.runTransaction(
      async (tx) => {
        const sub = (await tx.get(ref)).data();
        if (!sub) throw notFound("Submission not found");
        if (!EMAIL_SENDABLE_STATUSES.includes(sub.status)) {
          throw conflict("Submission does not have an entrance pass email to send");
        }
        const latestRun = [...(sub.runs ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
        if (!latestRun?.screenshotStorageKey) {
          throw conflict("Entrance pass screenshot is missing");
        }
        const targetEmail = requestedEmail || sub.guestEmail;
        const changed = targetEmail !== sub.guestEmail;
        tx.update(ref, {
          status: "submitted",
          ...(changed ? { guestEmail: targetEmail } : {}),
          updatedAt: new Date().toISOString()
        });
        return {
          submission: { ...sub, guestEmail: targetEmail },
          run: latestRun,
          previousEmail: sub.guestEmail,
          emailChanged: changed
        };
      }
    );

    if (emailChanged) {
      await this.audit?.record(actor, "submission.email_updated", "submission", submissionId, {
        previousEmail,
        guestEmail: submission.guestEmail
      });
    }

    let deliveryId: string | undefined;
    let emailAccepted = false;
    try {
      const screenshotBytes = await this.storage.getBytes(run.screenshotStorageKey!);
      if (!screenshotBytes) throw new Error("Entrance pass screenshot is missing from storage");
      deliveryId = (await this.chat.prepare(submissionId)).id ?? undefined;
      const guests = [...submission.guests].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      await this.email.sendEntrancePass(
        submission.guestEmail,
        await this.settings.getEmailTemplate(parsePurpose(submission.purpose)),
        this.passImages.createUrl(run.screenshotStorageKey!),
        {
          guests,
          purpose: submission.purpose,
          attachment: {
            filename: "matina-enclaves-entrance-pass.png",
            contentType: "image/png",
            bytes: screenshotBytes
          }
        }
      );
      emailAccepted = true;
      if (deliveryId) await this.chat.emailSent(submissionId, deliveryId);
      await this.updateRunAndStatus(submissionId, run.id, "submitted_email_sent", "submitted_email_sent", null);
      return { ok: true, status: "submitted_email_sent", guestEmail: submission.guestEmail };
    } catch (error) {
      if (emailAccepted) throw error;
      if (deliveryId) await this.chat.emailFailed(submissionId, deliveryId);
      const message = error instanceof Error ? error.message : "Could not email entrance pass";
      await this.updateRunAndStatus(
        submissionId,
        run.id,
        "submitted_email_failed",
        "submitted_email_failed",
        message
      );
      throw error;
    }
  }

  private async run(submissionId: string) {
    try {
      const submission = await this.loadSubmission(submissionId);
      const result = await this.runner.submit(submission);
      if (!result.ok && result.failureKind === "authentication_expired") {
        await this.finishRunAndRequeue(
          submissionId,
          result.error ?? "Google authentication expired"
        );
        await this.googleRecovery
          .recoverIfNeeded(result.error ?? "Google authentication expired")
          .catch(() => undefined);
        return;
      }

      let status: SubmissionStatus = result.ok
        ? "submitted"
        : result.retryable
          ? "ready_for_review"
          : "failed";
      let errorMessage = result.error ?? null;

      if (result.ok && result.screenshotKey) {
        let deliveryId: string | undefined;
        try {
          const screenshotBytes = await this.storage.getBytes(result.screenshotKey);
          if (!screenshotBytes) throw new Error("Entrance pass screenshot is missing from storage");
          deliveryId = (await this.chat.prepare(submissionId)).id ?? undefined;
          await this.email.sendEntrancePass(
            submission.guestEmail,
            await this.settings.getEmailTemplate(submission.purpose),
            this.passImages.createUrl(result.screenshotKey),
            {
              guests: submission.guests,
              purpose: submission.purpose,
              attachment: {
                filename: "matina-enclaves-entrance-pass.png",
                contentType: "image/png",
                bytes: screenshotBytes
              }
            }
          );
          status = "submitted_email_sent";
          if (deliveryId) await this.chat.emailSent(submissionId, deliveryId);
        } catch (error) {
          if (deliveryId) await this.chat.emailFailed(submissionId, deliveryId);
          errorMessage = error instanceof Error ? error.message : "Could not email entrance pass";
          status = "submitted_email_failed";
        }
      }

      await this.finishRun(submissionId, status, errorMessage, result.screenshotKey, status);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not confirm submission";
      await this.finishRun(submissionId, "failed", message, undefined, "failed", true);
    }
  }

  private async finishRunAndRequeue(submissionId: string, errorMessage: string) {
    const ref = this.db.submissions.doc(submissionId);
    await this.db.firestore.runTransaction(async (tx) => {
      const sub = (await tx.get(ref)).data();
      if (!sub) return;
      const now = new Date().toISOString();
      const runs = [...(sub.runs ?? [])];
      const idx = findLatestQueuedRunIndex(runs);
      if (idx >= 0) {
        runs[idx] = { ...runs[idx], status: "waiting_for_google_session", errorMessage, finishedAt: now };
      } else {
        runs.push({
          id: randomUUID(),
          status: "waiting_for_google_session",
          errorMessage,
          screenshotStorageKey: null,
          createdAt: now,
          finishedAt: now
        });
      }
      runs.push({
        id: randomUUID(),
        status: "queued",
        errorMessage: null,
        screenshotStorageKey: null,
        createdAt: now,
        finishedAt: null
      });
      tx.update(ref, { status: "queued", runs, updatedAt: now });
    });
  }

  private async finishRun(
    submissionId: string,
    runStatus: string,
    errorMessage: string | null,
    screenshotStorageKey: string | undefined,
    nextStatus: SubmissionStatus,
    onlyIfRunning = false
  ) {
    const ref = this.db.submissions.doc(submissionId);
    await this.db.firestore.runTransaction(async (tx) => {
      const sub = (await tx.get(ref)).data();
      if (!sub) return;
      const now = new Date().toISOString();
      const runs = [...(sub.runs ?? [])];
      const idx = findLatestQueuedRunIndex(runs);
      if (idx >= 0) {
        runs[idx] = {
          ...runs[idx],
          status: runStatus,
          errorMessage,
          screenshotStorageKey: screenshotStorageKey ?? runs[idx].screenshotStorageKey,
          finishedAt: now
        };
      } else {
        runs.push({
          id: randomUUID(),
          status: runStatus,
          errorMessage,
          screenshotStorageKey: screenshotStorageKey ?? null,
          createdAt: now,
          finishedAt: now
        });
      }
      const statusToWrite =
        onlyIfRunning && sub.status !== "queued" && sub.status !== "submitting" ? sub.status : nextStatus;
      tx.update(ref, { status: statusToWrite, runs, updatedAt: now });
    });
  }

  private async updateRunAndStatus(
    submissionId: string,
    runId: string,
    runStatus: string,
    submissionStatus: SubmissionStatus,
    errorMessage: string | null
  ) {
    const ref = this.db.submissions.doc(submissionId);
    await this.db.firestore.runTransaction(async (tx) => {
      const sub = (await tx.get(ref)).data();
      if (!sub) return;
      const now = new Date().toISOString();
      const runs = (sub.runs ?? []).map((r) =>
        r.id === runId ? { ...r, status: runStatus, errorMessage, finishedAt: now } : r
      );
      tx.update(ref, { status: submissionStatus, runs, updatedAt: now });
    });
  }

  private async loadSubmission(submissionId: string): Promise<GoogleFormSubmission> {
    const submission = (await this.db.submissions.doc(submissionId).get()).data();
    if (!submission) throw new Error("Submission not found");
    if (!BUILDING_CODES.includes(submission.buildingCode as BuildingCode)) {
      throw new Error("Invalid building code");
    }
    if (!PURPOSES.includes(submission.purpose as Purpose)) throw new Error("Invalid purpose");

    const orderedGuests = [...submission.guests].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const idFiles: GoogleFormFile[] = [];
    for (const file of orderedGuests.flatMap((guest) => guest.files)) {
      const bytes = await this.storage.getBytes(file.storageKey);
      if (!bytes) throw new Error(`ID file is missing from storage: ${file.filename}`);
      idFiles.push({
        filename: file.filename,
        contentType: file.contentType,
        bytes: toArrayBuffer(bytes)
      });
    }

    return {
      guestEmail: submission.guestEmail,
      buildingCode: submission.buildingCode as BuildingCode,
      unitNumber: submission.unitNumber,
      checkIn: `${submission.checkIn}T00:00:00.000Z`,
      checkOut: `${submission.checkOut}T00:00:00.000Z`,
      purpose: submission.purpose as Purpose,
      ownerName: submission.ownerName,
      ownerContact: submission.ownerContact,
      guests: orderedGuests.map((guest) => ({ fullName: guest.fullName, age: guest.age ?? null })),
      idFiles
    };
  }

  private async cleanupExpiredIdsAndScreenshots() {
    const nowIso = new Date().toISOString();
    const screenshotCutoff = new Date(Date.now() - 31 * 86_400_000).toISOString();
    const snap = await this.db.submissions.get();

    for (const doc of snap.docs) {
      const sub = doc.data();
      let changed = false;
      const keysToDelete: string[] = [];

      const guests = (sub.guests ?? []).map((guest) => {
        const kept = guest.files.filter((file) => {
          if (file.deleteAfter < nowIso) {
            keysToDelete.push(file.storageKey);
            changed = true;
            return false;
          }
          return true;
        });
        return { ...guest, files: kept };
      });

      const runs = (sub.runs ?? []).map((run) => {
        if (run.screenshotStorageKey && run.createdAt < screenshotCutoff) {
          keysToDelete.push(run.screenshotStorageKey);
          changed = true;
          return { ...run, screenshotStorageKey: null };
        }
        return run;
      });

      if (changed) {
        await Promise.allSettled(keysToDelete.map((key) => this.storage.delete(key)));
        await doc.ref.update({ guests, runs, updatedAt: nowIso });
      }
    }
  }

  private async cleanupExpiredFormFailureScreenshots() {
    let cursor: string | undefined;
    const cutoff = new Date(Date.now() - FORM_FAILURE_SCREENSHOT_RETENTION_MS);
    do {
      const page = await this.storage.list("automation/", cursor);
      cursor = page.nextCursor;
      const expired = page.objects.filter(
        (object) => isFormFailureScreenshotKey(object.key) && object.lastModified < cutoff
      );
      await Promise.allSettled(expired.map((object) => this.storage.delete(object.key)));
    } while (cursor);
  }

  private async cleanupOrphanUploads() {
    const snap = await this.db.submissions.get();
    const referencedKeys = new Set<string>();
    for (const doc of snap.docs) {
      for (const guest of doc.data().guests ?? []) {
        for (const file of guest.files ?? []) referencedKeys.add(file.storageKey);
      }
    }

    let cursor: string | undefined;
    const cutoff = new Date(Date.now() - 86_400_000);
    do {
      const page = await this.storage.list("ids/", cursor);
      cursor = page.nextCursor;
      const orphans = page.objects.filter(
        (object) => object.lastModified < cutoff && !referencedKeys.has(object.key)
      );
      await Promise.allSettled(orphans.map((object) => this.storage.delete(object.key)));
    } while (cursor);
  }
}

function findLatestQueuedRunIndex(runs: Array<{ status: string; createdAt: string }>) {
  let latestIdx = -1;
  let latestCreated = "";
  for (let i = 0; i < runs.length; i += 1) {
    if (runs[i].status === "queued" && runs[i].createdAt >= latestCreated) {
      latestIdx = i;
      latestCreated = runs[i].createdAt;
    }
  }
  return latestIdx;
}

function toArrayBuffer(bytes: Buffer) {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function parsePurpose(value: string): Purpose {
  if (PURPOSES.includes(value as Purpose)) return value as Purpose;
  throw new Error("Invalid purpose");
}
