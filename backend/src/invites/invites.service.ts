import { createHash, randomUUID } from "node:crypto";
import { nanoid } from "nanoid";
import type {
  CreateBookingInviteInput,
  CreateInviteInput,
  GuestSubmission,
  Purpose,
  RegenerateInviteInput,
  SubmissionStatus,
  UpdateInviteInput
} from "@cozy-d-714/shared";
import { clampExpectedGuestCount, guestRequiresId } from "@cozy-d-714/shared";
import type { AuditActor, AuditService } from "../audit/audit.service.js";
import { conflict, gone, notFound } from "../common/errors.js";
import { deleteAfterIso, safeFileName, uploadKey, type UploadRequest } from "../common/upload.js";
import { requiredEnv } from "../config/env.js";
import type { FirestoreDb } from "../db/firestore.js";
import type { BookingDoc, GuestEmbedded, HostexBookingAutomationDoc, InviteDoc, SubmissionDoc } from "../db/types.js";
import type { JobDispatcher } from "../jobs/job.dispatcher.js";
import { AI_REVIEW_MODEL, type SettingsService } from "../settings/settings.service.js";
import type { StorageService } from "../storage/storage.service.js";

export class InvitesService {
  constructor(
    private readonly db: FirestoreDb,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
    private readonly jobs?: JobDispatcher
  ) {}

  async create(input: CreateInviteInput) {
    const token = nanoid(32);
    const id = randomUUID();
    const now = new Date().toISOString();
    const expiresAt = input.expiresAt
      ? new Date(input.expiresAt).toISOString()
      : new Date(Date.now() + 7 * 86_400_000).toISOString();
    const invite: InviteDoc = {
      id,
      tokenHash: hashToken(token),
      publicToken: token,
      checkIn: input.checkIn,
      checkOut: input.checkOut,
      purpose: input.purpose,
      status: "open",
      expectedGuestCount: clampExpectedGuestCount(input.expectedGuestCount),
      expiresAt,
      submittedAt: null,
      revokedAt: null,
      revokedReason: null,
      bookingId: null,
      parentInviteId: null,
      createdAt: now
    };
    await this.db.invites.doc(id).set(invite);
    return {
      token,
      guestUrl: `${requiredEnv("PUBLIC_APP_URL").replace(/\/+$/, "")}/invite/${token}`,
      expiresAt
    };
  }

  async list() {
    const snap = await this.db.invites.where("status", "==", "open").get();
    const invites = snap.docs
      .map((doc) => doc.data())
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 50);

    const origin = requiredEnv("PUBLIC_APP_URL").replace(/\/+$/, "");
    const bookingIds = [...new Set(invites.flatMap((i) => (i.bookingId ? [i.bookingId] : [])))];
    const [bookingsMap, automationsMap] = await Promise.all([
      this.loadBookingsMap(bookingIds),
      this.loadAutomationsByInvite(invites.map((i) => i.id))
    ]);

    const nowIso = new Date().toISOString();
    return {
      invites: invites.map((invite) => {
        const booking = invite.bookingId ? bookingsMap.get(invite.bookingId) : undefined;
        const automation = automationsMap.get(invite.id);
        return {
          id: invite.id,
          guestUrl: invite.publicToken ? `${origin}/invite/${invite.publicToken}` : null,
          checkIn: invite.checkIn,
          checkOut: invite.checkOut,
          purpose: invite.purpose,
          status: invite.expiresAt < nowIso ? "expired" : "open",
          expectedGuestCount: invite.expectedGuestCount,
          expiresAt: invite.expiresAt,
          createdAt: invite.createdAt,
          booking: booking
            ? {
                id: booking.id,
                guestName: booking.guestName,
                channelType: booking.channelType,
                stayCode: booking.stayCode
              }
            : null,
          hostex: automation
            ? {
                channelType: automation.channelType,
                status: automation.status,
                dueAt: automation.dueAt,
                attempts: automation.attempts,
                sentAt: automation.sentAt,
                confirmedAt: automation.confirmedAt,
                lastError: automation.lastError
              }
            : undefined
        };
      })
    };
  }

  async remove(id: string) {
    const invite = (await this.db.invites.doc(id).get()).data();
    if (!invite) throw notFound("Invite not found");
    const autoSnap = await this.db.hostexBookingAutomations.where("inviteId", "==", id).limit(1).get();
    if (!autoSnap.empty) throw conflict("Hostex-managed invites cannot be deleted");
    if (invite.status !== "open") throw conflict("Only open invites can be deleted");
    await this.db.invites.doc(id).delete();
    return { ok: true };
  }

  async createForBooking(bookingId: string, input: CreateBookingInviteInput, actor?: AuditActor) {
    const booking = (await this.db.bookings.doc(bookingId).get()).data();
    if (!booking) throw notFound("Booking not found");
    if (booking.status !== "accepted") throw conflict("Only accepted bookings can receive links");

    if (input.purpose === "Tenant") {
      const auto = (await this.db.hostexBookingAutomations.doc(bookingId).get()).data();
      if (auto) {
        const existingInvite = (await this.db.invites.doc(auto.inviteId).get()).data();
        if (existingInvite && existingInvite.status === "open" && existingInvite.expiresAt > new Date().toISOString()) {
          throw conflict("This booking already has an active scheduled Tenant link");
        }
      }
    }

    const created = await this.createInviteRecord({
      bookingId,
      checkIn: booking.checkIn,
      checkOut: booking.checkOut,
      purpose: input.purpose,
      expectedGuestCount: clampExpectedGuestCount(input.expectedGuestCount ?? booking.numberOfGuests),
      expiresAt: input.expiresAt
        ? new Date(input.expiresAt).toISOString()
        : new Date(Date.now() + 7 * 86_400_000).toISOString()
    });
    await this.audit.record(actor, "invite.created", "invite", created.inviteId, {
      bookingId,
      purpose: input.purpose,
      expectedGuestCount: created.expectedGuestCount
    });
    return created;
  }

  async update(id: string, input: UpdateInviteInput, actor?: AuditActor) {
    const ref = this.db.invites.doc(id);
    const invite = (await ref.get()).data();
    if (!invite) throw notFound("Invite not found");
    if (invite.status !== "open" || invite.expiresAt <= new Date().toISOString() || invite.revokedAt) {
      throw conflict("Only an active pending link can be edited");
    }
    const autoSnap = await this.db.hostexBookingAutomations.where("inviteId", "==", id).limit(1).get();
    if (!autoSnap.empty && input.purpose && input.purpose !== "Tenant") {
      throw conflict("An automated invitation must remain Tenant");
    }
    const patch: Partial<InviteDoc> = {};
    if (input.purpose !== undefined) patch.purpose = input.purpose;
    if (input.expiresAt !== undefined) patch.expiresAt = new Date(input.expiresAt).toISOString();
    if (input.expectedGuestCount !== undefined) {
      patch.expectedGuestCount = clampExpectedGuestCount(input.expectedGuestCount);
    }
    if (Object.keys(patch).length) await ref.update(patch);
    await this.audit.record(actor, "invite.updated", "invite", id, {
      purpose: patch.purpose ?? invite.purpose,
      expectedGuestCount: patch.expectedGuestCount ?? invite.expectedGuestCount,
      expiresAt: patch.expiresAt ?? invite.expiresAt
    });
    return { ok: true };
  }

  async regenerate(id: string, input: RegenerateInviteInput, actor?: AuditActor) {
    const inviteRef = this.db.invites.doc(id);
    const invite = (await inviteRef.get()).data();
    if (!invite) throw notFound("Invite not found");

    const autoSnap = await this.db.hostexBookingAutomations.where("inviteId", "==", id).limit(1).get();
    const token = nanoid(32);
    const newId = randomUUID();
    const now = new Date().toISOString();
    const expiresAt = input.expiresAt
      ? new Date(input.expiresAt).toISOString()
      : new Date(Date.now() + 7 * 86_400_000).toISOString();

    const created: InviteDoc = {
      id: newId,
      tokenHash: hashToken(token),
      publicToken: token,
      bookingId: invite.bookingId,
      parentInviteId: invite.id,
      checkIn: invite.checkIn,
      checkOut: invite.checkOut,
      purpose: invite.purpose,
      status: "open",
      expectedGuestCount: invite.expectedGuestCount,
      expiresAt,
      submittedAt: null,
      revokedAt: null,
      revokedReason: null,
      createdAt: now
    };

    const batch = this.db.firestore.batch();
    batch.update(inviteRef, {
      ...(invite.status === "open" ? { status: "revoked" as const } : {}),
      revokedAt: now,
      revokedReason: "Regenerated by admin"
    });
    if (!autoSnap.empty) {
      batch.update(autoSnap.docs[0].ref, {
        status: "cancelled",
        nextAttemptAt: null,
        lastError: "Scheduled delivery suppressed because the link was regenerated",
        updatedAt: now
      });
    }
    batch.set(this.db.invites.doc(newId), created);
    await batch.commit();

    await this.audit.record(actor, "invite.regenerated", "invite", created.id, {
      bookingId: created.bookingId,
      replacedInviteId: invite.id,
      purpose: created.purpose,
      expectedGuestCount: created.expectedGuestCount
    });
    return {
      id: created.id,
      guestUrl: `${requiredEnv("PUBLIC_APP_URL").replace(/\/+$/, "")}/invite/${token}`,
      expiresAt
    };
  }

  async assignBooking(id: string, bookingId: string | null, actor?: AuditActor) {
    const inviteRef = this.db.invites.doc(id);
    const invite = (await inviteRef.get()).data();
    if (!invite) throw notFound("Invite not found");
    const autoSnap = await this.db.hostexBookingAutomations.where("inviteId", "==", id).limit(1).get();
    if (!autoSnap.empty) throw conflict("Automated links cannot be reassigned");
    if (bookingId) {
      const booking = (await this.db.bookings.doc(bookingId).get()).data();
      if (!booking) throw notFound("Booking not found");
      if (invite.checkIn !== booking.checkIn || invite.checkOut !== booking.checkOut) {
        throw conflict("Invite dates must match the selected booking");
      }
    }
    await inviteRef.update({ bookingId });
    // Keep denormalized bookingId in sync on any submission for this invite
    const subSnap = await this.db.submissions.where("inviteId", "==", id).limit(1).get();
    if (!subSnap.empty) {
      await subSnap.docs[0].ref.update({ bookingId, updatedAt: new Date().toISOString() });
    }
    await this.audit.record(actor, "invite.booking_assigned", "invite", id, { bookingId });
    return { ok: true };
  }

  private async createInviteRecord(input: {
    bookingId: string;
    checkIn: string;
    checkOut: string;
    purpose: Purpose;
    expectedGuestCount: number;
    expiresAt: string;
  }) {
    const token = nanoid(32);
    const id = randomUUID();
    const invite: InviteDoc = {
      id,
      tokenHash: hashToken(token),
      publicToken: token,
      bookingId: input.bookingId,
      parentInviteId: null,
      checkIn: input.checkIn,
      checkOut: input.checkOut,
      purpose: input.purpose,
      status: "open",
      expectedGuestCount: input.expectedGuestCount,
      expiresAt: input.expiresAt,
      submittedAt: null,
      revokedAt: null,
      revokedReason: null,
      createdAt: new Date().toISOString()
    };
    await this.db.invites.doc(id).set(invite);
    return {
      inviteId: id,
      token,
      guestUrl: `${requiredEnv("PUBLIC_APP_URL").replace(/\/+$/, "")}/invite/${token}`,
      expiresAt: invite.expiresAt,
      expectedGuestCount: invite.expectedGuestCount
    };
  }

  async getPublic(token: string) {
    const invite = await this.findOpen(token);
    return {
      token,
      checkIn: invite.checkIn,
      checkOut: invite.checkOut,
      buildingCode: process.env.BUILDING_CODE ?? "D",
      unitNumber: process.env.UNIT_NUMBER ?? "714",
      purpose: invite.purpose,
      ownerName: requiredEnv("OWNER_NAME"),
      ownerContact: requiredEnv("OWNER_CONTACT"),
      expectedGuestCount: invite.expectedGuestCount
    };
  }

  async presignUpload(token: string, request: UploadRequest) {
    const invite = await this.findOpen(token);
    const key = uploadKey(`ids/${invite.id}`, request.filename);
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

  async submit(token: string, input: GuestSubmission) {
    const invite = await this.findOpen(token);
    if (input.guests.length !== invite.expectedGuestCount) {
      throw conflict(
        `This registration expects ${invite.expectedGuestCount} guest${invite.expectedGuestCount === 1 ? "" : "s"}`
      );
    }

    const [autoQueue, aiIdCheck] = await Promise.all([
      this.settings.isAutoQueueEnabled(),
      this.settings.isAiIdCheckEnabled()
    ]);
    const needsAiCheck = aiIdCheck && input.guests.some((_, index) => guestRequiresId(index));
    const initialStatus: SubmissionStatus = needsAiCheck
      ? "ai_check_pending"
      : autoQueue
        ? "queued"
        : "ready_for_review";

    for (const [index, guest] of input.guests.entries()) {
      if (guestRequiresId(index) && !guest.idFileKey) {
        throw conflict(`Valid ID is required for ${guest.fullName}`);
      }
    }

    const files = new Map<string, Awaited<ReturnType<StorageService["head"]>>>();
    for (const key of input.guests.flatMap((guest) => (guest.idFileKey ? [guest.idFileKey] : []))) {
      const object = await this.storage.head(key);
      if (!object || !key.startsWith(`ids/${invite.id}/`)) {
        throw conflict("An uploaded ID file is missing");
      }
      files.set(key, object);
    }

    const submissionId = randomUUID();
    const now = new Date().toISOString();
    const deleteAfter = new Date(Date.now() + 31 * 86_400_000).toISOString();

    const guests: GuestEmbedded[] = input.guests.map((guest, index) => {
      const guestId = randomUUID();
      const object = guest.idFileKey ? files.get(guest.idFileKey) : undefined;
      return {
        id: guestId,
        fullName: guest.fullName,
        age: null,
        requiresId: guestRequiresId(index),
        createdAt: now,
        files: guest.idFileKey
          ? [
              {
                id: randomUUID(),
                storageKey: guest.idFileKey,
                filename: object?.metadata.originalName ?? guest.idFileKey.split("/").at(-1) ?? "guest-id",
                contentType: object?.contentType ?? "application/octet-stream",
                sizeBytes: object?.size ?? 0,
                deleteAfter,
                createdAt: now
              }
            ]
          : []
      };
    });

    const submission: SubmissionDoc = {
      id: submissionId,
      inviteId: invite.id,
      bookingId: invite.bookingId,
      guestEmail: input.guestEmail,
      buildingCode: process.env.BUILDING_CODE ?? "D",
      unitNumber: process.env.UNIT_NUMBER ?? "714",
      checkIn: invite.checkIn,
      checkOut: invite.checkOut,
      purpose: invite.purpose,
      ownerName: requiredEnv("OWNER_NAME"),
      ownerContact: requiredEnv("OWNER_CONTACT"),
      status: initialStatus,
      createdAt: now,
      updatedAt: now,
      guests,
      aiReview: needsAiCheck
        ? {
            status: "pending",
            model: AI_REVIEW_MODEL,
            results: [],
            error: null,
            checkedAt: null,
            notificationSentAt: null,
            notificationError: null,
            createdAt: now,
            updatedAt: now
          }
        : null,
      runs:
        !needsAiCheck && autoQueue
          ? [
              {
                id: randomUUID(),
                status: "queued",
                errorMessage: null,
                screenshotStorageKey: null,
                createdAt: now,
                finishedAt: null
              }
            ]
          : [],
      chatDeliveries: []
    };

    await this.db.firestore.runTransaction(async (tx) => {
      const inviteRef = this.db.invites.doc(invite.id);
      const freshInvite = (await tx.get(inviteRef)).data();
      if (
        !freshInvite ||
        freshInvite.status !== "open" ||
        freshInvite.expiresAt < new Date().toISOString() ||
        freshInvite.revokedAt
      ) {
        throw gone("Invite is expired or already used");
      }
      tx.set(this.db.submissions.doc(submissionId), submission);
      tx.update(inviteRef, { status: "submitted", submittedAt: now });
    });

    if (initialStatus === "ai_check_pending") await this.jobs?.enqueue("aiReview.queue");
    else if (initialStatus === "queued") await this.jobs?.enqueue("automation.queue");
    return { submissionId, status: initialStatus };
  }

  private async findOpen(token: string) {
    const snap = await this.db.invites.where("tokenHash", "==", hashToken(token)).limit(1).get();
    const invite = snap.docs[0]?.data();
    if (!invite) throw notFound("Invite not found");
    if (invite.status !== "open" || invite.expiresAt < new Date().toISOString() || invite.revokedAt) {
      throw gone("Invite is expired or already used");
    }
    return invite;
  }

  private async loadBookingsMap(bookingIds: string[]) {
    const map = new Map<string, BookingDoc>();
    if (!bookingIds.length) return map;
    const refs = bookingIds.map((id) => this.db.bookings.doc(id));
    const snaps = await this.db.firestore.getAll(...refs);
    for (const snap of snaps) {
      const data = snap.data() as BookingDoc | undefined;
      if (data) map.set(data.id, data);
    }
    return map;
  }

  private async loadAutomationsByInvite(inviteIds: string[]) {
    const map = new Map<string, HostexBookingAutomationDoc>();
    if (!inviteIds.length) return map;
    for (let i = 0; i < inviteIds.length; i += 30) {
      const chunk = inviteIds.slice(i, i + 30);
      const snap = await this.db.hostexBookingAutomations.where("inviteId", "in", chunk).get();
      for (const doc of snap.docs) {
        const data = doc.data();
        map.set(data.inviteId, data);
      }
    }
    return map;
  }
}

export function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}
