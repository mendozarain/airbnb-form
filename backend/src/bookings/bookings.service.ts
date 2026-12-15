import { randomUUID } from "node:crypto";
import { nanoid } from "nanoid";
import {
  clampExpectedGuestCount,
  isDirectBooking,
  isRelayEmail,
  type ParsedCreateManualBookingInput,
  type ParsedUpdateManualBookingInput
} from "@cozy-d-714/shared";
import type { AuditActor, AuditService } from "../audit/audit.service.js";
import { type EmailService, renderRegistrationInviteEmail } from "../automation/email.service.js";
import { badRequest, conflict, notFound, serviceUnavailable } from "../common/errors.js";
import { requiredEnv } from "../config/env.js";
import type { FirestoreDb } from "../db/firestore.js";
import type {
  BookingDoc,
  HostexBookingAutomationDoc,
  HostexMessageDeliveryDoc,
  InviteDoc,
  SubmissionDoc
} from "../db/types.js";
import { HostexApiError, type HostexClient, HostexUncertainSendError } from "../hostex/hostex.client.js";
import { deliveryDueAt } from "../hostex/hostex.time.js";
import { hashToken } from "../invites/invites.service.js";
import { bookingRegistrationStatus } from "./registration-status.js";

const MESSAGE = (firstName: string, guestUrl: string) =>
  `Hi ${firstName}, please complete the guest registration form for your upcoming stay at Cozy Davao D-714 before arrival: ${guestUrl}\n\n` +
  "Please enter the full name of every guest staying, and upload a photo of your own valid ID. Thank you!";

export class BookingsService {
  constructor(
    private readonly db: FirestoreDb,
    private readonly hostex: HostexClient,
    private readonly audit: AuditService,
    private readonly email: EmailService
  ) {}

  async list(input: { start?: string; end?: string; status?: string; query?: string }) {
    const query = input.query?.trim().toLowerCase();
    const [bookingsSnap, invitesSnap, submissionsSnap] = await Promise.all([
      this.db.bookings.get(),
      this.db.invites.get(),
      this.db.submissions.get()
    ]);

    const submissionByInvite = new Map<string, SubmissionDoc>();
    for (const doc of submissionsSnap.docs) {
      const s = doc.data();
      submissionByInvite.set(s.inviteId, s);
    }

    const invitesByBooking = new Map<string, Array<InviteDoc & { submission: SubmissionDoc | null }>>();
    for (const doc of invitesSnap.docs) {
      const invite = doc.data();
      if (!invite.bookingId) continue;
      const list = invitesByBooking.get(invite.bookingId) ?? [];
      list.push({ ...invite, submission: submissionByInvite.get(invite.id) ?? null });
      invitesByBooking.set(invite.bookingId, list);
    }

    const filtered = bookingsSnap.docs
      .map((doc) => doc.data())
      .filter((b) => {
        if (input.start && b.checkIn < input.start) return false;
        if (input.end && b.checkIn > input.end) return false;
        if (input.status && b.status !== input.status) return false;
        if (query) {
          const hay = [b.guestName, b.guestEmail, b.reservationCode, b.stayCode]
            .filter(Boolean)
            .join(" ")
            .toLowerCase();
          if (!hay.includes(query)) return false;
        }
        return true;
      })
      .map((b) => ({
        ...b,
        invites: invitesByBooking.get(b.id) ?? []
      }))
      .sort(compareRegistrationBookings)
      .slice(0, 500);

    return { bookings: filtered.map(bookingSummary) };
  }

  async createManual(input: ParsedCreateManualBookingInput, actor?: AuditActor) {
    const bookingId = randomUUID();
    const inviteId = randomUUID();
    const token = nanoid(32);
    const now = new Date().toISOString();
    const suffix = randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase();
    const reservationCode = `DIRECT-${input.checkIn.replaceAll("-", "")}-${suffix}`;
    const numberOfGuests = clampExpectedGuestCount(input.numberOfGuests);
    const timeZone = process.env.HOSTEX_TIMEZONE ?? "Asia/Manila";
    const defaultExpiresAtMs = Math.max(
      Date.now() + 7 * 86_400_000,
      deliveryDueAt(input.checkIn, timeZone).getTime() + 7 * 86_400_000
    );
    const expiresAt = input.expiresAt
      ? new Date(input.expiresAt).toISOString()
      : new Date(defaultExpiresAtMs).toISOString();

    const booking: BookingDoc = {
      id: bookingId,
      reservationCode,
      stayCode: reservationCode,
      propertyId: Number(process.env.HOSTEX_PROPERTY_ID ?? "12684960"),
      channelType: "direct",
      channelId: null,
      listingId: null,
      status: "accepted",
      stayStatus: null,
      guestName: input.guestName || "Direct guest",
      guestEmail: input.guestEmail ?? null,
      guestPhone: input.guestPhone ?? null,
      numberOfGuests,
      numberOfAdults: numberOfGuests,
      numberOfChildren: 0,
      conversationId: null,
      checkIn: input.checkIn,
      checkOut: input.checkOut,
      bookedAt: now,
      cancelledAt: null,
      creator: actor?.email ?? "admin",
      remarks: input.remarks ?? null,
      lastSyncedAt: now,
      createdAt: now,
      updatedAt: now
    };

    const invite: InviteDoc = {
      id: inviteId,
      tokenHash: hashToken(token),
      publicToken: token,
      bookingId,
      parentInviteId: null,
      checkIn: input.checkIn,
      checkOut: input.checkOut,
      purpose: input.purpose,
      status: "open",
      expectedGuestCount: numberOfGuests,
      expiresAt,
      submittedAt: null,
      revokedAt: null,
      revokedReason: null,
      createdAt: now
    };

    const batch = this.db.firestore.batch();
    batch.set(this.db.bookings.doc(bookingId), booking);
    batch.set(this.db.invites.doc(inviteId), invite);
    await batch.commit();

    await this.audit.record(actor, "booking.created", "booking", bookingId, {
      reservationCode,
      checkIn: booking.checkIn,
      checkOut: booking.checkOut,
      numberOfGuests,
      purpose: invite.purpose,
      inviteId
    });

    return {
      booking: bookingSummary({ ...booking, invites: [{ ...invite, submission: null }] }),
      inviteId,
      guestUrl: inviteUrl(token),
      expiresAt
    };
  }

  async updateManual(id: string, input: ParsedUpdateManualBookingInput, actor?: AuditActor) {
    const ref = this.db.bookings.doc(id);
    const booking = (await ref.get()).data();
    if (!booking) throw notFound("Booking not found");
    if (!isDirectBooking(booking.channelType)) {
      throw conflict("Only manual direct bookings can be edited");
    }

    const nextCheckIn = input.checkIn ?? booking.checkIn;
    const nextCheckOut = input.checkOut ?? booking.checkOut;
    if (nextCheckOut < nextCheckIn) {
      throw badRequest("Check-out must be on or after check-in");
    }

    const now = new Date().toISOString();
    const patch: Partial<BookingDoc> = { updatedAt: now };
    if (input.guestName !== undefined) patch.guestName = input.guestName || "Direct guest";
    if (input.guestEmail !== undefined) patch.guestEmail = input.guestEmail;
    if (input.guestPhone !== undefined) patch.guestPhone = input.guestPhone;
    if (input.checkIn !== undefined) patch.checkIn = input.checkIn;
    if (input.checkOut !== undefined) patch.checkOut = input.checkOut;
    if (input.numberOfGuests !== undefined) {
      const count = clampExpectedGuestCount(input.numberOfGuests);
      patch.numberOfGuests = count;
      patch.numberOfAdults = count;
    }
    if (input.remarks !== undefined) patch.remarks = input.remarks;

    const datesChanged = nextCheckIn !== booking.checkIn || nextCheckOut !== booking.checkOut;
    const batch = this.db.firestore.batch();
    batch.update(ref, patch);

    if (datesChanged) {
      const invitesSnap = await this.db.invites.where("bookingId", "==", id).get();
      const timeZone = process.env.HOSTEX_TIMEZONE ?? "Asia/Manila";
      const minExpiresAt = new Date(
        Math.max(
          Date.now() + 7 * 86_400_000,
          deliveryDueAt(nextCheckIn, timeZone).getTime() + 7 * 86_400_000
        )
      ).toISOString();
      for (const invDoc of invitesSnap.docs) {
        const invite = invDoc.data();
        if (invite.status === "open" && !invite.revokedAt) {
          batch.update(invDoc.ref, {
            checkIn: nextCheckIn,
            checkOut: nextCheckOut,
            ...(invite.expiresAt < minExpiresAt ? { expiresAt: minExpiresAt } : {})
          });
        }
      }
    }

    await batch.commit();
    await this.audit.record(actor, "booking.updated", "booking", id, {
      checkIn: nextCheckIn,
      checkOut: nextCheckOut,
      numberOfGuests: patch.numberOfGuests ?? booking.numberOfGuests
    });

    return this.get(id);
  }

  async removeManual(id: string, actor?: AuditActor) {
    const ref = this.db.bookings.doc(id);
    const booking = (await ref.get()).data();
    if (!booking) throw notFound("Booking not found");
    if (!isDirectBooking(booking.channelType)) {
      throw conflict("Only manual direct bookings can be deleted");
    }

    const [invitesSnap, subsSnap] = await Promise.all([
      this.db.invites.where("bookingId", "==", id).get(),
      this.db.submissions.where("bookingId", "==", id).limit(1).get()
    ]);
    if (!subsSnap.empty) {
      throw conflict("Delete submitted registrations before removing this booking");
    }
    const inviteIds = invitesSnap.docs.map((doc) => doc.id);
    for (let i = 0; i < inviteIds.length; i += 30) {
      const chunk = inviteIds.slice(i, i + 30);
      const linkedSubs = await this.db.submissions.where("inviteId", "in", chunk).limit(1).get();
      if (!linkedSubs.empty) {
        throw conflict("Delete submitted registrations before removing this booking");
      }
    }

    const batch = this.db.firestore.batch();
    for (const invDoc of invitesSnap.docs) batch.delete(invDoc.ref);
    batch.delete(ref);
    await batch.commit();

    await this.audit.record(actor, "booking.deleted", "booking", id, {
      reservationCode: booking.reservationCode
    });
    return { ok: true };
  }

  async get(id: string) {
    const booking = (await this.db.bookings.doc(id).get()).data();
    if (!booking) throw notFound("Booking not found");

    const [invitesSnap, deliveriesSnap, autoSnap] = await Promise.all([
      this.db.invites.where("bookingId", "==", id).get(),
      this.db.hostexMessageDeliveries.where("bookingId", "==", id).get(),
      this.db.hostexBookingAutomations.doc(id).get()
    ]);

    const invites = invitesSnap.docs
      .map((doc) => doc.data())
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    const inviteIds = invites.map((i) => i.id);
    const [submissionsMap, emailEvents] = await Promise.all([
      this.loadSubmissionsByInvite(inviteIds),
      this.loadEmailEvents(inviteIds)
    ]);

    const deliveriesByInvite = new Map<string, HostexMessageDeliveryDoc[]>();
    for (const doc of deliveriesSnap.docs) {
      const d = doc.data();
      const list = deliveriesByInvite.get(d.inviteId) ?? [];
      list.push(d);
      deliveriesByInvite.set(d.inviteId, list);
    }
    for (const list of deliveriesByInvite.values()) {
      list.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    }

    const automation = autoSnap.data() ?? null;
    const invitesWithSubs = invites.map((invite) => ({
      ...invite,
      submission: submissionsMap.get(invite.id) ?? null,
      hostexAutomation: automation?.inviteId === invite.id ? automation : null,
      hostexDeliveries: deliveriesByInvite.get(invite.id) ?? []
    }));

    const summary = bookingSummary({ ...booking, invites: invitesWithSubs });

    return {
      booking: {
        ...summary,
        channelId: booking.channelId,
        listingId: booking.listingId,
        numberOfAdults: booking.numberOfAdults,
        numberOfChildren: booking.numberOfChildren,
        numberOfInfants: booking.numberOfInfants ?? null,
        numberOfPets: booking.numberOfPets ?? null,
        bookedAt: booking.bookedAt,
        cancelledAt: booking.cancelledAt,
        hostexCreatedAt: booking.hostexCreatedAt ?? null,
        creator: booking.creator ?? null,
        rates: booking.rates ?? null,
        payment: booking.payment ?? null,
        checkInDetails: booking.checkInDetails ?? null,
        remarks: booking.remarks ?? null,
        channelRemarks: booking.channelRemarks ?? null,
        tags: booking.tags ?? [],
        customChannel: booking.customChannel ?? null,
        guests: booking.guests ?? [],
        customFields: booking.customFields ?? null,
        inReservationBox: booking.inReservationBox ?? null,
        additionalFees: booking.additionalFees ?? [],
        checkinGuideImages: booking.checkinGuideImages ?? [],
        channelDetails: booking.channelDetails ?? null,
        registrations: invitesWithSubs.map((invite) => ({
          invite: inviteSummary(invite, booking),
          submission: invite.submission
            ? {
                id: invite.submission.id,
                guestEmail: invite.submission.guestEmail,
                checkIn: invite.submission.checkIn,
                checkOut: invite.submission.checkOut,
                status: invite.submission.status,
                createdAt: invite.submission.createdAt
              }
            : null,
          deliveries: [
            ...(invite.hostexAutomation &&
            !invite.hostexDeliveries.some((delivery) => delivery.kind === "automated")
              ? [
                  {
                    id: invite.hostexAutomation.id,
                    kind: "automated" as const,
                    status: invite.hostexAutomation.status,
                    attempts: invite.hostexAutomation.attempts,
                    sentAt: invite.hostexAutomation.sentAt,
                    confirmedAt: invite.hostexAutomation.confirmedAt,
                    lastError: invite.hostexAutomation.lastError
                  }
                ]
              : []),
            ...invite.hostexDeliveries.map((delivery) => ({
              id: delivery.id,
              kind: delivery.kind,
              status: delivery.status,
              attempts: delivery.attempts,
              sentAt: delivery.sentAt,
              confirmedAt: delivery.confirmedAt,
              lastError: delivery.lastError
            })),
            ...emailEvents
              .filter((event) => event.entityId === invite.id)
              .map((event) => ({
                id: event.id,
                kind: "email" as const,
                status: "sent",
                attempts: 1,
                to: (event.details as { to?: string } | null)?.to ?? null,
                sentAt: event.createdAt,
                confirmedAt: null,
                lastError: null
              }))
          ]
        }))
      }
    };
  }

  async uncategorized() {
    const [invitesSnap, submissionsSnap] = await Promise.all([
      this.db.invites.where("bookingId", "==", null).get(),
      this.db.submissions.get()
    ]);
    const submissionByInvite = new Map<string, SubmissionDoc>();
    for (const doc of submissionsSnap.docs) {
      const s = doc.data();
      submissionByInvite.set(s.inviteId, s);
    }
    const nowIso = new Date().toISOString();
    const invites = invitesSnap.docs
      .map((doc) => {
        const invite = doc.data();
        return { ...invite, submission: submissionByInvite.get(invite.id) ?? null };
      })
      .sort(compareRegistrationInvites)
      .slice(0, 500);

    return {
      registrations: invites.map((invite) => ({
        invite: {
          id: invite.id,
          guestUrl: invite.publicToken ? inviteUrl(invite.publicToken) : null,
          checkIn: invite.checkIn,
          checkOut: invite.checkOut,
          purpose: invite.purpose,
          status: invite.revokedAt
            ? "revoked"
            : invite.status === "open" && invite.expiresAt < nowIso
              ? "expired"
              : invite.status,
          expectedGuestCount: invite.expectedGuestCount,
          expiresAt: invite.expiresAt,
          createdAt: invite.createdAt,
          booking: null
        },
        submission: invite.submission
          ? {
              id: invite.submission.id,
              guestEmail: invite.submission.guestEmail,
              checkIn: invite.submission.checkIn,
              checkOut: invite.submission.checkOut,
              status: invite.submission.status,
              createdAt: invite.submission.createdAt
            }
          : null,
        deliveries: []
      }))
    };
  }

  async sendInvite(inviteId: string, allowUnknownDuplicate: boolean, actor?: AuditActor) {
    const invite = (await this.db.invites.doc(inviteId).get()).data();
    if (!invite) throw notFound("Invite not found");
    const booking = invite.bookingId ? (await this.db.bookings.doc(invite.bookingId).get()).data() : undefined;
    if (!booking) throw conflict("Assign this link to a Hostex booking before sending");
    if (!booking.conversationId) throw conflict("This booking has no Hostex conversation");
    if (invite.status !== "open" || invite.expiresAt <= new Date().toISOString() || invite.revokedAt) {
      throw conflict("Only an active link can be sent");
    }

    const deliveriesSnap = await this.db.hostexMessageDeliveries.where("inviteId", "==", inviteId).get();
    const existing = deliveriesSnap.docs
      .map((doc) => doc.data())
      .filter((d) => d.kind === "manual")
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];

    if (existing && (existing.status === "sent" || existing.status === "confirmed")) {
      return { status: existing.status, alreadySent: true };
    }
    if (existing?.status === "unknown" && !allowUnknownDuplicate) {
      throw conflict("Delivery outcome is unknown; confirm duplicate risk before retrying");
    }

    const deliveryId = randomUUID();
    const now = new Date().toISOString();
    const delivery: HostexMessageDeliveryDoc = {
      id: deliveryId,
      inviteId,
      bookingId: booking.id,
      kind: "manual",
      conversationId: booking.conversationId,
      status: "sending",
      attempts: 1,
      nextAttemptAt: null,
      lastAttemptAt: now,
      sentAt: null,
      confirmedAt: null,
      requestId: null,
      lastError: null,
      createdAt: now,
      updatedAt: now
    };
    await this.db.hostexMessageDeliveries.doc(deliveryId).set(delivery);

    try {
      const guestUrl = inviteUrl(invite.publicToken);
      const result = await this.hostex.sendMessage(
        booking.conversationId,
        MESSAGE(firstName(booking.guestName), guestUrl)
      );
      const sentAt = new Date().toISOString();
      await this.db.hostexMessageDeliveries.doc(deliveryId).update({
        status: "sent",
        sentAt,
        requestId: result.requestId,
        updatedAt: sentAt
      });
      await this.audit.record(actor, "invite.sent", "invite", inviteId, {
        bookingId: booking.id,
        deliveryId,
        kind: "manual"
      });
      return { status: "sent" };
    } catch (error) {
      const uncertain = error instanceof HostexUncertainSendError;
      await this.db.hostexMessageDeliveries.doc(deliveryId).update({
        status: uncertain ? "unknown" : "blocked",
        requestId: error instanceof HostexApiError ? error.requestId : null,
        lastError: safeError(error),
        updatedAt: new Date().toISOString()
      });
      if (!uncertain) throw error;
      return { status: "unknown" };
    }
  }

  async emailInvite(inviteId: string, to: string, actor?: AuditActor) {
    const invite = (await this.db.invites.doc(inviteId).get()).data();
    if (!invite) throw notFound("Invite not found");
    const booking = invite.bookingId ? (await this.db.bookings.doc(invite.bookingId).get()).data() : undefined;
    if (!booking) throw conflict("Assign this link to a booking before emailing it");
    if (invite.status !== "open" || invite.expiresAt <= new Date().toISOString() || invite.revokedAt) {
      throw conflict("Only an active link can be emailed");
    }
    if (!this.email.configured()) throw serviceUnavailable("Email sending is not configured");

    const message = renderRegistrationInviteEmail({
      guestName: booking.guestName,
      guestUrl: inviteUrl(invite.publicToken),
      checkIn: invite.checkIn,
      checkOut: invite.checkOut,
      purpose: invite.purpose
    });
    const result = await this.email.sendMessage({ to, subject: message.subject, html: message.html });

    if (isRelayEmail(booking.guestEmail)) {
      await this.db.bookings.doc(booking.id).update({ guestEmail: to, updatedAt: new Date().toISOString() });
    }
    await this.audit.record(actor, "invite.emailed", "invite", inviteId, {
      to,
      bookingId: booking.id,
      messageId: result.messageId
    });
    return { status: "sent", to };
  }

  async reconcileInvite(inviteId: string, actor?: AuditActor) {
    const [deliveriesSnap, inviteSnap] = await Promise.all([
      this.db.hostexMessageDeliveries.where("inviteId", "==", inviteId).get(),
      this.db.invites.doc(inviteId).get()
    ]);
    const delivery = deliveriesSnap.docs
      .map((doc) => doc.data())
      .filter((d) => d.kind === "manual")
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    const invite = inviteSnap.data();
    if (!delivery || !invite) throw notFound("Hostex message delivery not found");
    if (!delivery.conversationId) throw conflict("This delivery has no Hostex conversation");

    const guestUrl = inviteUrl(invite.publicToken);
    const conversation = await this.hostex.getConversation(delivery.conversationId);
    const confirmed = conversation.messages.some(
      (message) => message.sender_role !== "guest" && message.content?.includes(guestUrl)
    );
    if (confirmed) {
      const now = new Date().toISOString();
      await this.db.hostexMessageDeliveries.doc(delivery.id).update({
        status: "confirmed",
        confirmedAt: now,
        lastError: null,
        updatedAt: now
      });
      await this.audit.record(actor, "invite.delivery_confirmed", "invite", inviteId, {
        deliveryId: delivery.id
      });
    }
    return { ok: true, confirmed, status: confirmed ? "confirmed" : delivery.status };
  }

  private async loadSubmissionsByInvite(inviteIds: string[]) {
    const map = new Map<string, SubmissionDoc>();
    for (let i = 0; i < inviteIds.length; i += 30) {
      const chunk = inviteIds.slice(i, i + 30);
      const snap = await this.db.submissions.where("inviteId", "in", chunk).get();
      for (const doc of snap.docs) {
        const s = doc.data();
        map.set(s.inviteId, s);
      }
    }
    return map;
  }

  private async loadEmailEvents(inviteIds: string[]) {
    const results: Array<{ id: string; entityId: string; details: Record<string, unknown> | null; createdAt: string }> =
      [];
    for (let i = 0; i < inviteIds.length; i += 30) {
      const chunk = inviteIds.slice(i, i + 30);
      const snap = await this.db.adminAuditEvents
        .where("entityType", "==", "invite")
        .where("entityId", "in", chunk)
        .get();
      for (const doc of snap.docs) {
        const event = doc.data();
        if (event.action === "invite.emailed") results.push(event);
      }
    }
    return results.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
}

function bookingSummary(booking: BookingDoc & { invites: Array<InviteDoc & { submission: SubmissionDoc | null }> }) {
  return {
    id: booking.id,
    reservationCode: booking.reservationCode,
    stayCode: booking.stayCode,
    propertyId: booking.propertyId,
    channelType: booking.channelType,
    status: booking.status,
    guestName: booking.guestName,
    guestEmail: booking.guestEmail,
    guestPhone: booking.guestPhone,
    numberOfGuests: booking.numberOfGuests,
    conversationId: booking.conversationId,
    checkIn: booking.checkIn,
    checkOut: booking.checkOut,
    lastSyncedAt: booking.lastSyncedAt,
    registrationStatus: bookingRegistrationStatus(booking.invites, booking.checkOut),
    registrationCount: booking.invites.length
  };
}

function inviteSummary(
  invite: InviteDoc & { hostexAutomation: HostexBookingAutomationDoc | null },
  booking: BookingDoc
) {
  const nowIso = new Date().toISOString();
  return {
    id: invite.id,
    guestUrl: invite.publicToken ? inviteUrl(invite.publicToken) : null,
    checkIn: invite.checkIn,
    checkOut: invite.checkOut,
    purpose: invite.purpose,
    status: invite.revokedAt
      ? ("revoked" as const)
      : invite.status === "open" && invite.expiresAt < nowIso
        ? ("expired" as const)
        : invite.status,
    expectedGuestCount: invite.expectedGuestCount,
    expiresAt: invite.expiresAt,
    createdAt: invite.createdAt,
    booking: {
      id: booking.id,
      guestName: booking.guestName,
      channelType: booking.channelType,
      stayCode: booking.stayCode
    },
    hostex: invite.hostexAutomation
      ? {
          channelType: invite.hostexAutomation.channelType,
          status: invite.hostexAutomation.status,
          dueAt: invite.hostexAutomation.dueAt,
          attempts: invite.hostexAutomation.attempts,
          sentAt: invite.hostexAutomation.sentAt,
          confirmedAt: invite.hostexAutomation.confirmedAt,
          lastError: invite.hostexAutomation.lastError
        }
      : undefined
  };
}

function inviteUrl(publicToken: string | null) {
  if (!publicToken) throw conflict("Invite has no public URL");
  return `${requiredEnv("PUBLIC_APP_URL").replace(/\/+$/, "")}/invite/${publicToken}`;
}

function firstName(value: string | null) {
  return value?.trim().split(/\s+/)[0] || "there";
}

function safeError(error: unknown) {
  const message = error instanceof Error ? error.message : "Hostex message failed";
  return message.replace(/[A-Za-z0-9_-]{24,}/g, "[redacted]").slice(0, 500);
}

type RegistrationListBooking = {
  id: string;
  bookedAt: string | Date | null;
  createdAt: string | Date;
  invites: Array<{ createdAt: string | Date; submission: { createdAt: string | Date } | null }>;
};

export function compareRegistrationBookings(left: RegistrationListBooking, right: RegistrationListBooking) {
  const leftActivity = latestRegistrationActivity(left.invites);
  const rightActivity = latestRegistrationActivity(right.invites);
  if (leftActivity !== null || rightActivity !== null) {
    if (leftActivity === null) return 1;
    if (rightActivity === null) return -1;
    if (leftActivity !== rightActivity) return rightActivity - leftActivity;
  }
  const leftBooked = toMs(left.bookedAt ?? left.createdAt);
  const rightBooked = toMs(right.bookedAt ?? right.createdAt);
  if (leftBooked !== rightBooked) return rightBooked - leftBooked;
  const createdDifference = toMs(right.createdAt) - toMs(left.createdAt);
  return createdDifference || left.id.localeCompare(right.id);
}

function latestRegistrationActivity(invites: RegistrationListBooking["invites"]) {
  if (!invites.length) return null;
  return Math.max(
    ...invites.map((invite) => Math.max(toMs(invite.createdAt), invite.submission ? toMs(invite.submission.createdAt) : 0))
  );
}

export function compareRegistrationInvites(
  left: { id: string; createdAt: string | Date; submission: { createdAt: string | Date } | null },
  right: { id: string; createdAt: string | Date; submission: { createdAt: string | Date } | null }
) {
  return (
    Math.max(toMs(right.createdAt), right.submission ? toMs(right.submission.createdAt) : 0) -
      Math.max(toMs(left.createdAt), left.submission ? toMs(left.submission.createdAt) : 0) ||
    left.id.localeCompare(right.id)
  );
}

function toMs(value: string | Date) {
  return typeof value === "string" ? Date.parse(value) : value.getTime();
}
