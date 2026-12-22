import { randomUUID } from "node:crypto";
import {
  guestRequiresId,
  SUBMISSION_STATUSES,
  type SubmissionStatus,
  type UpdateSubmissionInput
} from "@cozy-d-714/shared";
import type { AuditActor, AuditService } from "../audit/audit.service.js";
import type { PassImageService } from "../automation/pass-image.service.js";
import { conflict, notFound } from "../common/errors.js";
import { deleteAfterIso, safeFileName, uploadKey, type UploadRequest } from "../common/upload.js";
import type { FirestoreDb } from "../db/firestore.js";
import type { GuestEmbedded, GuestFileEmbedded } from "../db/types.js";
import type { JobDispatcher } from "../jobs/job.dispatcher.js";
import { AI_REVIEW_MODEL, type SettingsService } from "../settings/settings.service.js";
import type { StorageService } from "../storage/storage.service.js";

export class SubmissionsService {
  constructor(
    private readonly db: FirestoreDb,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
    private readonly jobs?: JobDispatcher,
    private readonly passImages?: PassImageService
  ) {}

  async list(filter?: string) {
    const statuses = new Set(statusesFor(filter));
    const snap = await this.db.submissions.orderBy("createdAt", "desc").limit(200).get();
    const submissions = snap.docs
      .map((doc) => doc.data())
      .filter((s) => statuses.has(s.status))
      .slice(0, 50);

    return {
      submissions: submissions.map((submission) => ({
        id: submission.id,
        guestEmail: submission.guestEmail,
        checkIn: submission.checkIn,
        checkOut: submission.checkOut,
        status: submission.status,
        createdAt: submission.createdAt
      }))
    };
  }

  async get(id: string) {
    const submission = (await this.db.submissions.doc(id).get()).data();
    if (!submission) throw notFound("Submission not found");

    const runs = [...(submission.runs ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const chatDeliveries = [...(submission.chatDeliveries ?? [])].sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt)
    );
    const guests = await Promise.all(
      [...(submission.guests ?? [])]
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map(async (guest) => ({
          id: guest.id,
          fullName: guest.fullName,
          age: guest.age,
          requiresId: guest.requiresId,
          files: await Promise.all(
            [...(guest.files ?? [])]
              .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
              .map(async (file) => ({
                id: file.id,
                filename: file.filename,
                contentType: file.contentType,
                sizeBytes: file.sizeBytes,
                url: await this.storage
                  .presignGet(file.storageKey, {
                    filename: file.filename,
                    contentType: file.contentType,
                    expiresInSeconds: 900
                  })
                  .catch(() => `/api/admin/files/${file.id}`)
              }))
          )
        }))
    );

    const passKey = runs.find((run) => run.screenshotStorageKey)?.screenshotStorageKey;
    let entrancePassUrl: string | null = null;
    if (passKey && this.passImages) {
      try {
        entrancePassUrl = this.passImages.createUrl(passKey);
      } catch {
        entrancePassUrl = null;
      }
    }

    return {
      submission: {
        id: submission.id,
        guestEmail: submission.guestEmail,
        buildingCode: submission.buildingCode,
        unitNumber: submission.unitNumber,
        checkIn: submission.checkIn,
        checkOut: submission.checkOut,
        purpose: submission.purpose,
        ownerName: submission.ownerName,
        ownerContact: submission.ownerContact,
        status: submission.status,
        createdAt: submission.createdAt,
        latestError: runs[0]?.errorMessage ?? null,
        entrancePassUrl,
        chatDeliveries: chatDeliveries.map((delivery) => ({
          id: delivery.id,
          status: delivery.status,
          message: delivery.message,
          emailSentAt: delivery.emailSentAt,
          sentAt: delivery.sentAt,
          createdAt: delivery.createdAt,
          lastError: delivery.lastError
        })),
        aiReview: submission.aiReview
          ? {
              status: submission.aiReview.status,
              model: submission.aiReview.model,
              checkedAt: submission.aiReview.checkedAt,
              notificationSentAt: submission.aiReview.notificationSentAt,
              notificationError: submission.aiReview.notificationError,
              error: submission.aiReview.error,
              results: Array.isArray(submission.aiReview.results) ? submission.aiReview.results : []
            }
          : null,
        guests
      }
    };
  }

  async presignEditUpload(id: string, request: UploadRequest) {
    const submission = (await this.db.submissions.doc(id).get()).data();
    if (!submission) throw notFound("Submission not found");
    ensureEditable(submission.status);
    const key = uploadKey(`admin-edits/${id}`, request.filename);
    const metadata = { originalName: safeFileName(request.filename), deleteAfter: deleteAfterIso() };
    const uploadUrl = await this.storage.presignPut(key, {
      contentType: request.contentType,
      contentLength: request.size,
      metadata
    });
    return {
      key,
      filename: request.filename,
      size: request.size,
      uploadUrl,
      headers: this.storage.presignPutHeaders({ contentType: request.contentType, metadata })
    };
  }

  async update(id: string, input: UpdateSubmissionInput, actor?: AuditActor) {
    const ref = this.db.submissions.doc(id);
    const submission = (await ref.get()).data();
    if (!submission) throw notFound("Submission not found");
    ensureEditable(submission.status);

    const aiIdCheck = await this.settings.isAiIdCheckEnabled();
    const needsAiCheck = aiIdCheck && input.guests.some((_, index) => guestRequiresId(index));
    const existingGuests = new Map(submission.guests.map((guest) => [guest.id, guest]));
    const retainedIds = new Set(input.guests.flatMap((guest) => guest.retainFileIds));
    const existingFiles = new Map(
      submission.guests.flatMap((guest) => guest.files.map((file) => [file.id, file]))
    );
    for (const fileId of retainedIds) {
      if (!existingFiles.has(fileId)) {
        throw conflict("A retained ID file does not belong to this registration");
      }
    }

    const uploaded = new Map<string, Awaited<ReturnType<StorageService["head"]>>>();
    for (const key of input.guests.flatMap((guest) => (guest.idFileKey ? [guest.idFileKey] : []))) {
      const object = await this.storage.head(key);
      if (!object || !key.startsWith(`admin-edits/${id}/`)) {
        throw conflict("An edited ID file is missing");
      }
      uploaded.set(key, object);
    }

    for (const [index, guest] of input.guests.entries()) {
      if (guest.id && !existingGuests.has(guest.id)) {
        throw conflict("A guest does not belong to this registration");
      }
      if (guestRequiresId(index) && guest.retainFileIds.length === 0 && !guest.idFileKey) {
        throw conflict(`Valid ID is required for ${guest.fullName}`);
      }
    }

    const now = new Date().toISOString();
    const deleteAfter = new Date(Date.now() + 31 * 86_400_000).toISOString();
    const nextGuests: GuestEmbedded[] = input.guests.map((guest, index) => {
      const previous = guest.id ? existingGuests.get(guest.id) : undefined;
      const guestFiles: GuestFileEmbedded[] = guest.retainFileIds.map((fileId) => existingFiles.get(fileId)!);
      if (guest.idFileKey) {
        const object = uploaded.get(guest.idFileKey)!;
        guestFiles.push({
          id: randomUUID(),
          storageKey: guest.idFileKey,
          filename: object?.metadata.originalName ?? guest.idFileKey.split("/").at(-1) ?? "guest-id",
          contentType: object?.contentType ?? "application/octet-stream",
          sizeBytes: object?.size ?? 0,
          deleteAfter,
          createdAt: now
        });
      }
      return {
        id: previous?.id ?? randomUUID(),
        fullName: guest.fullName,
        age: previous?.age ?? null,
        requiresId: guestRequiresId(index),
        createdAt: previous?.createdAt ?? now,
        files: guestFiles
      };
    });

    const nextStatus: SubmissionStatus = needsAiCheck ? "ai_check_pending" : "ready_for_review";
    const batch = this.db.firestore.batch();
    batch.update(ref, {
      guestEmail: input.guestEmail,
      purpose: input.purpose,
      status: nextStatus,
      guests: nextGuests,
      aiReview: needsAiCheck
        ? {
            status: "pending",
            model: AI_REVIEW_MODEL,
            results: [],
            error: null,
            checkedAt: null,
            notificationSentAt: null,
            notificationError: null,
            createdAt: submission.aiReview?.createdAt ?? now,
            updatedAt: now
          }
        : null,
      updatedAt: now
    });
    batch.update(this.db.invites.doc(submission.inviteId), { purpose: input.purpose });
    await batch.commit();

    const removedKeys = submission.guests
      .flatMap((guest) => guest.files)
      .filter((file) => !retainedIds.has(file.id))
      .map((file) => file.storageKey);
    await Promise.allSettled(removedKeys.map((key) => this.storage.delete(key)));
    await this.audit.record(actor, "submission.updated", "submission", id, {
      guestCount: input.guests.length,
      purpose: input.purpose,
      previousStatus: submission.status,
      status: nextStatus
    });
    if (needsAiCheck) await this.jobs?.enqueue("aiReview.queue");
    return { ok: true, status: nextStatus };
  }

  async confirm(id: string) {
    const ref = this.db.submissions.doc(id);
    const outcome = await this.db.firestore.runTransaction(async (tx) => {
      const submission = (await tx.get(ref)).data();
      if (!submission) throw notFound("Submission not found");
      if (submission.status === "queued" || submission.status === "submitting") {
        return { ok: true, queued: true, alreadyRunning: true, status: submission.status };
      }
      if (submission.status !== "ready_for_review" && submission.status !== "failed") {
        throw conflict("Submission cannot be confirmed in its current state");
      }
      const now = new Date().toISOString();
      const runs = [
        ...(submission.runs ?? []),
        {
          id: randomUUID(),
          status: "queued",
          errorMessage: null,
          screenshotStorageKey: null,
          createdAt: now,
          finishedAt: null
        }
      ];
      tx.update(ref, { status: "queued", runs, updatedAt: now });
      return { ok: true, queued: true, status: "queued" as const };
    });

    if (!outcome.alreadyRunning) await this.jobs?.enqueue("automation.queue");
    return outcome;
  }

  async reject(id: string) {
    const ref = this.db.submissions.doc(id);
    await this.db.firestore.runTransaction(async (tx) => {
      const submission = (await tx.get(ref)).data();
      if (!submission || (submission.status !== "ready_for_review" && submission.status !== "failed")) {
        throw conflict("Submission cannot be rejected");
      }
      tx.update(ref, { status: "rejected", updatedAt: new Date().toISOString() });
    });
    return { ok: true };
  }

  async reset(id: string) {
    const ref = this.db.submissions.doc(id);
    await this.db.firestore.runTransaction(async (tx) => {
      const submission = (await tx.get(ref)).data();
      if (!submission || (submission.status !== "queued" && submission.status !== "submitting")) {
        throw conflict("Submission is not queued or submitting");
      }
      const now = new Date().toISOString();
      const runs = [
        ...(submission.runs ?? []),
        {
          id: randomUUID(),
          status: "reset_to_ready_for_review",
          errorMessage: "Manually reset stale submitting status",
          screenshotStorageKey: null,
          createdAt: now,
          finishedAt: now
        }
      ];
      tx.update(ref, { status: "ready_for_review", runs, updatedAt: now });
    });
    return { ok: true };
  }

  async remove(id: string) {
    const ref = this.db.submissions.doc(id);
    const submission = (await ref.get()).data();
    if (!submission) throw notFound("Submission not found");

    const keys = [
      ...submission.guests.flatMap((guest) => guest.files.map((file) => file.storageKey)),
      ...submission.runs.flatMap((run) => (run.screenshotStorageKey ? [run.screenshotStorageKey] : []))
    ];
    await ref.delete();
    await Promise.allSettled(keys.map((key) => this.storage.delete(key)));
    return { ok: true, deletedFiles: keys.length };
  }
}

function ensureEditable(status: SubmissionStatus) {
  if (
    status !== "ready_for_review" &&
    status !== "failed" &&
    status !== "rejected" &&
    status !== "ai_review_required" &&
    status !== "ai_check_pending"
  ) {
    throw conflict("Registration can no longer be edited after PMO processing begins");
  }
}

function statusesFor(filter?: string): SubmissionStatus[] {
  if (filter === "ready_for_review") {
    return [
      "ai_check_pending",
      "ai_checking",
      "ai_review_required",
      "ready_for_review",
      "queued",
      "submitting",
      "failed",
      "submitted_email_failed"
    ];
  }
  if (filter === "done") return ["submitted", "submitted_email_sent"];
  if (filter === "rejected") return ["rejected"];
  return [...SUBMISSION_STATUSES];
}
