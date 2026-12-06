import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { Timestamp } from "firebase-admin/firestore";
import { nanoid } from "nanoid";
import { clampExpectedGuestCount } from "@cozy-d-714/shared";
import { conflict, notFound } from "../common/errors.js";
import { type FirestoreDb, isAlreadyExistsError } from "../db/firestore.js";
import type {
  BookingDoc,
  HostexBookingAutomationDoc,
  HostexDeliveryStatusValue,
  HostexMessageDeliveryDoc,
  HostexWebhookEventDoc,
  InviteDoc
} from "../db/types.js";
import type { JobDispatcher } from "../jobs/job.dispatcher.js";
import {
  HostexApiError,
  type HostexClient,
  HostexUncertainSendError,
  type HostexReservation
} from "./hostex.client.js";
import { addDaysToDateOnly, deliveryDueAt, endOfCheckInDay, localDate } from "./hostex.time.js";

const DELIVERY_MESSAGE = (firstName: string, guestUrl: string) =>
  `Hi ${firstName}, please complete the guest registration form for your upcoming stay at Cozy Davao D-714 before arrival: ${guestUrl}\n\n` +
  "Please enter the full name of every guest staying, and upload a photo of your own valid ID. Thank you!";

const AUTOMATIC_SENDABLE: HostexDeliveryStatusValue[] = ["scheduled", "retry_wait"];

const ACTIONABLE_WEBHOOK_EVENTS = new Set([
  "reservation_created",
  "reservation_updated",
  "reservation_cancelled",
  "message_created"
]);

const WEBHOOK_BATCH_SIZE = 10;

type HostexWebhookPayload = {
  event?: unknown;
  event_type?: unknown;
  event_id?: unknown;
  reservation_code?: unknown;
  stay_code?: unknown;
  property_id?: unknown;
  listing_id?: unknown;
  conversation_id?: unknown;
  message_id?: unknown;
  timestamp?: unknown;
  data?: unknown;
  [key: string]: unknown;
};

type WebhookAuthentication = "verified" | "invalid" | "unconfigured";

export class HostexService {
  private processingWebhooks = false;
  private syncingReservations = false;
  private processingDeliveries = false;

  constructor(
    private readonly db: FirestoreDb,
    private readonly client: HostexClient,
    private readonly jobs?: JobDispatcher
  ) {}

  async authenticateWebhook(
    providedSecret: string | undefined,
    providedBootstrapToken: string | undefined
  ): Promise<WebhookAuthentication> {
    if (!providedSecret) return "invalid";

    const configuredSecret = process.env.HOSTEX_WEBHOOK_SECRET?.trim();
    if (configuredSecret) return secureEqual(providedSecret, configuredSecret) ? "verified" : "invalid";

    const ref = this.db.hostexWebhookCredentials.doc("primary");
    const credential = (await ref.get()).data();
    const providedDigest = hashToken(providedSecret);
    if (credential) {
      return secureEqual(providedDigest, credential.secretDigest) ? "verified" : "invalid";
    }

    const bootstrapToken = process.env.HOSTEX_WEBHOOK_BOOTSTRAP_TOKEN?.trim();
    if (!bootstrapToken) return "unconfigured";
    if (!secureEqual(providedBootstrapToken, bootstrapToken)) return "invalid";

    try {
      await ref.create({
        id: "primary",
        secretDigest: providedDigest,
        capturedAt: new Date().toISOString()
      });
      return "verified";
    } catch (error) {
      if (!isAlreadyExistsError(error)) throw error;
      const raced = (await ref.get()).data();
      return raced && secureEqual(providedDigest, raced.secretDigest) ? "verified" : "invalid";
    }
  }

  async status() {
    const configuredSecret = Boolean(process.env.HOSTEX_WEBHOOK_SECRET?.trim());
    const credential = configuredSecret
      ? null
      : (await this.db.hostexWebhookCredentials.doc("primary").get()).data() ?? null;
    return {
      webhookVerified: configuredSecret || Boolean(credential),
      webhookVerifiedAt: credential?.capturedAt ?? null,
      automationEnabled: this.automationEnabled()
    };
  }

  async enqueueWebhook(payload: HostexWebhookPayload) {
    const data = recordValue(payload.data);
    const event = stringValue(payload.event) ?? stringValue(payload.event_type);
    if (!event) {
      return { ok: true, ignored: true };
    }

    const timestamp = parseTimestamp(payload.timestamp ?? data?.timestamp);
    const eventId = stringValue(payload.event_id) ?? stringValue(data?.event_id);
    const sanitizedPayload = sanitizeRecord(payload);
    const values = {
      event,
      eventId,
      reservationCode: stringValue(payload.reservation_code) ?? stringValue(data?.reservation_code),
      stayCode: stringValue(payload.stay_code) ?? stringValue(data?.stay_code),
      propertyId: numberValue(payload.property_id) ?? numberValue(data?.property_id),
      listingId: stringValue(payload.listing_id) ?? stringValue(data?.listing_id),
      conversationId: stringValue(payload.conversation_id) ?? stringValue(data?.conversation_id),
      messageId: stringValue(payload.message_id) ?? stringValue(data?.message_id),
      eventTimestamp: timestamp.toISOString(),
      payload: sanitizedPayload
    };
    const dedupeInput = eventId
      ? { event, eventId }
      : {
          event: values.event,
          reservationCode: values.reservationCode,
          stayCode: values.stayCode,
          propertyId: values.propertyId,
          listingId: values.listingId,
          conversationId: values.conversationId,
          messageId: values.messageId,
          eventTimestamp: values.eventTimestamp,
          payload: sanitizedPayload
        };
    const dedupeKey = createHash("sha256").update(canonicalJson(dedupeInput)).digest("hex");
    const now = new Date();
    const isActionable = ACTIONABLE_WEBHOOK_EVENTS.has(event) || event.startsWith("reservation_");

    const doc: HostexWebhookEventDoc = {
      id: dedupeKey,
      dedupeKey,
      ...values,
      status: isActionable ? "pending" : "processed",
      attempts: isActionable ? 0 : 1,
      nextAttemptAt: null,
      lastError: null,
      createdAt: now.toISOString(),
      processedAt: isActionable ? null : now.toISOString(),
      expireAt: Timestamp.fromDate(new Date(now.getTime() + 30 * 86_400_000))
    };

    try {
      await this.db.webhookEvents.doc(dedupeKey).create(doc);
      if (isActionable) {
        await this.jobs?.enqueue("hostex.webhooks");
        return { ok: true, queued: true };
      }
      return { ok: true, recorded: true };
    } catch (error) {
      if (isAlreadyExistsError(error)) return { ok: true, duplicate: true };
      throw error;
    }
  }

  async processWebhookEvents() {
    if (this.processingWebhooks) return;
    this.processingWebhooks = true;
    try {
      const staleCutoff = new Date(Date.now() - 10 * 60_000).toISOString();
      const staleSnap = await this.db.webhookEvents.where("status", "==", "processing").get();
      for (const doc of staleSnap.docs) {
        const data = doc.data();
        if (data.createdAt < staleCutoff && data.attempts < 5) {
          await doc.ref.update({
            status: "failed",
            nextAttemptAt: new Date().toISOString(),
            lastError: "Recovered a webhook event interrupted during processing"
          });
        }
      }

      let processedCount = 0;
      for (let index = 0; index < WEBHOOK_BATCH_SIZE; index += 1) {
        const event = await this.claimWebhookEvent();
        if (!event) break;
        processedCount += 1;
        try {
          if (event.event === "message_created" && event.conversationId) {
            await this.reconcileConversation(event.conversationId);
          } else if (event.reservationCode && event.stayCode) {
            const reservation = await this.client.getReservation(event.reservationCode, event.stayCode);
            if (reservation) await this.syncReservation(reservation, this.automationEnabled());
            else await this.cancelDelivery(event.stayCode, "Reservation is no longer available in Hostex");
          } else if (event.reservationCode) {
            const reservations = await this.client.getReservationsByCode(event.reservationCode);
            if (reservations.length > 0) {
              for (const reservation of reservations) {
                await this.syncReservation(reservation, this.automationEnabled());
              }
            } else {
              const existingSnap = await this.db.bookings
                .where("reservationCode", "==", event.reservationCode)
                .get();
              for (const doc of existingSnap.docs) {
                await this.cancelDelivery(doc.data().stayCode, "Reservation is no longer available in Hostex");
              }
            }
          }
          await this.db.webhookEvents.doc(event.id).update({
            status: "processed",
            processedAt: new Date().toISOString(),
            nextAttemptAt: null,
            lastError: null
          });
        } catch (error) {
          const retryAt = new Date(Date.now() + Math.min(event.attempts, 5) * 60_000);
          await this.db.webhookEvents.doc(event.id).update({
            status: "failed",
            nextAttemptAt: retryAt.toISOString(),
            lastError: safeError(error)
          });
          if (event.attempts < 5) await this.jobs?.wakeAt("hostex.webhooks", retryAt);
        }
      }
      if (processedCount === WEBHOOK_BATCH_SIZE) {
        const remaining = await this.db.webhookEvents.where("status", "==", "pending").limit(1).get();
        if (!remaining.empty) await this.jobs?.enqueue("hostex.webhooks");
      }
    } finally {
      this.processingWebhooks = false;
    }
  }

  async scheduledReservationSync() {
    await this.syncUpcoming(this.automationEnabled());
  }

  async processDeliveryQueue() {
    if (this.processingDeliveries || !this.automationEnabled()) return;
    this.processingDeliveries = true;
    try {
      await this.recoverStaleSending();
      const nowIso = new Date().toISOString();
      const snap = await this.db.hostexBookingAutomations.where("status", "==", "retry_wait").get();
      const retries = snap.docs
        .map((doc) => doc.data())
        .filter((d) => d.attempts < 5 && (!d.nextAttemptAt || d.nextAttemptAt <= nowIso))
        .sort((a, b) => (a.nextAttemptAt ?? "").localeCompare(b.nextAttemptAt ?? ""))
        .slice(0, 10);
      for (const delivery of retries) await this.sendDelivery(delivery.id, false, false);
    } finally {
      this.processingDeliveries = false;
    }
  }

  async syncNow() {
    if (this.syncingReservations) return { ok: true, alreadyRunning: true };
    this.syncingReservations = true;
    try {
      const today = localDate(new Date(), this.timeZone());
      const start = addDaysToDateOnly(today, -730);
      const end = addDaysToDateOnly(today, 365);
      let found = 0;
      let cursor = start;
      while (cursor <= end) {
        const chunkEnd = minDate(addDaysToDateOnly(cursor, 179), end);
        const reservations = await this.client.listReservations({
          propertyId: this.propertyId(),
          startCheckIn: cursor,
          endCheckIn: chunkEnd
        });
        found += reservations.length;
        for (const reservation of reservations) await this.syncReservation(reservation, false);
        cursor = addDaysToDateOnly(chunkEnd, 1);
      }
      return { ok: true, found, sent: 0 };
    } finally {
      this.syncingReservations = false;
    }
  }

  async sendNow(inviteId: string, allowUnknownDuplicate = false) {
    const snap = await this.db.hostexBookingAutomations.where("inviteId", "==", inviteId).limit(1).get();
    const delivery = snap.docs[0]?.data();
    if (!delivery) throw notFound("Hostex invite delivery not found");
    if (delivery.status === "unknown" && !allowUnknownDuplicate) {
      throw conflict("Delivery outcome is unknown; confirm duplicate risk before retrying");
    }
    return this.sendDelivery(delivery.id, true, allowUnknownDuplicate);
  }

  async reconcileInvite(inviteId: string) {
    const snap = await this.db.hostexBookingAutomations.where("inviteId", "==", inviteId).limit(1).get();
    const delivery = snap.docs[0]?.data();
    if (!delivery) throw notFound("Hostex invite delivery not found");
    const confirmed = await this.reconcileDelivery(delivery.id, false);
    const current = (await this.db.hostexBookingAutomations.doc(delivery.id).get()).data();
    return { ok: true, confirmed, status: current?.status };
  }

  private async syncUpcoming(sendDue: boolean) {
    if (this.syncingReservations) return { ok: true, alreadyRunning: true };
    this.syncingReservations = true;
    try {
      const timeZone = this.timeZone();
      const today = localDate(new Date(), timeZone);
      const reservations = await this.client.listReservations({
        propertyId: this.propertyId(),
        startCheckIn: today,
        endCheckIn: addDaysToDateOnly(today, 1)
      });
      let sent = 0;
      for (const reservation of reservations) {
        const result = await this.syncReservation(reservation, sendDue);
        if (result?.status === "sent") sent += 1;
      }
      return { ok: true, found: reservations.length, sent };
    } finally {
      this.syncingReservations = false;
    }
  }

  private async syncReservation(reservation: HostexReservation, sendDue: boolean) {
    if (reservation.property_id !== this.propertyId()) return null;
    const booking = await this.upsertBooking(reservation);
    if (reservation.status !== "accepted") {
      await this.cancelDelivery(reservation.stay_code, `Reservation status is ${reservation.status}`, {
        status: reservation.status,
        cancelledAt: optionalIso(reservation.cancelled_at)
      });
      return null;
    }

    const delivery = await this.upsertAcceptedReservation(reservation, booking);
    if (!sendDue || !isDeliveryDue(delivery.invite.checkIn, delivery.dueAt, this.timeZone())) {
      return delivery;
    }
    return this.sendDelivery(delivery.id, false, false);
  }

  private async upsertBooking(reservation: HostexReservation) {
    const checkIn = reservation.check_in_date.slice(0, 10);
    const checkOut = reservation.check_out_date.slice(0, 10);
    const now = new Date().toISOString();

    const bookingSnap = await this.db.bookings.where("stayCode", "==", reservation.stay_code).limit(1).get();
    if (!bookingSnap.empty) {
      const existingBooking = bookingSnap.docs[0].data();
      const booking: BookingDoc = {
        ...existingBooking,
        ...bookingValues(reservation, checkIn, checkOut, now),
        updatedAt: now
      };
      await bookingSnap.docs[0].ref.set(booking);
      return booking;
    }

    const id = randomUUID();
    const booking: BookingDoc = {
      id,
      ...bookingValues(reservation, checkIn, checkOut, now),
      createdAt: now,
      updatedAt: now
    };
    await this.db.bookings.doc(id).set(booking);
    return booking;
  }

  private async upsertAcceptedReservation(reservation: HostexReservation, existingOrNewBooking?: BookingDoc) {
    const dueAt = deliveryDueAt(reservation.check_in_date, this.timeZone()).toISOString();
    const expiresAt = new Date(Date.parse(dueAt) + 7 * 86_400_000).toISOString();
    const checkIn = reservation.check_in_date.slice(0, 10);
    const checkOut = reservation.check_out_date.slice(0, 10);
    const now = new Date().toISOString();
    const booking = existingOrNewBooking ?? (await this.upsertBooking(reservation));

    const autoRef = this.db.hostexBookingAutomations.doc(booking.id);
    const existingAuto = (await autoRef.get()).data();
    if (existingAuto) {
      const recoverCancelled = existingAuto.status === "cancelled";
      const recoverMissingConversation =
        existingAuto.status === "blocked" &&
        existingAuto.lastError === "Hostex reservation has no conversation" &&
        Boolean(reservation.conversation_id);
      const status: HostexDeliveryStatusValue =
        recoverCancelled || recoverMissingConversation
          ? reservation.conversation_id
            ? "scheduled"
            : "blocked"
          : existingAuto.status;

      const updatedAuto: HostexBookingAutomationDoc = {
        ...existingAuto,
        reservationCode: reservation.reservation_code,
        propertyId: reservation.property_id,
        channelType: reservation.channel_type,
        conversationId: reservation.conversation_id ?? null,
        dueAt,
        status,
        nextAttemptAt: recoverCancelled || recoverMissingConversation ? null : existingAuto.nextAttemptAt,
        lastError:
          recoverCancelled || recoverMissingConversation
            ? reservation.conversation_id
              ? null
              : "Hostex reservation has no conversation"
            : existingAuto.lastError,
        updatedAt: now
      };

      const inviteRef = this.db.invites.doc(existingAuto.inviteId);
      const existingInvite = (await inviteRef.get()).data()!;
      const batch = this.db.firestore.batch();
      batch.set(autoRef, updatedAuto);
      if (existingInvite.status === "open") {
        batch.update(inviteRef, { checkIn, checkOut, expiresAt });
      }
      await batch.commit();
      return { ...updatedAuto, invite: { ...existingInvite, checkIn, checkOut, expiresAt } };
    }

    const token = nanoid(32);
    const inviteId = randomUUID();
    const invite: InviteDoc = {
      id: inviteId,
      tokenHash: hashToken(token),
      publicToken: token,
      checkIn,
      checkOut,
      purpose: "Tenant",
      status: "open",
      expectedGuestCount: clampExpectedGuestCount(booking.numberOfGuests),
      expiresAt,
      submittedAt: null,
      revokedAt: null,
      revokedReason: null,
      bookingId: booking.id,
      parentInviteId: null,
      createdAt: now
    };
    const automation: HostexBookingAutomationDoc = {
      id: booking.id,
      inviteId,
      bookingId: booking.id,
      reservationCode: reservation.reservation_code,
      stayCode: reservation.stay_code,
      propertyId: reservation.property_id,
      channelType: reservation.channel_type,
      conversationId: reservation.conversation_id ?? null,
      dueAt,
      status: reservation.conversation_id ? "scheduled" : "blocked",
      attempts: 0,
      nextAttemptAt: null,
      lastAttemptAt: null,
      sentAt: null,
      confirmedAt: null,
      requestId: null,
      lastError: reservation.conversation_id ? null : "Hostex reservation has no conversation",
      createdAt: now,
      updatedAt: now
    };

    const created = await this.db.firestore.runTransaction(async (tx) => {
      const raced = (await tx.get(autoRef)).data();
      if (raced) {
        const racedInvite = (await tx.get(this.db.invites.doc(raced.inviteId))).data()!;
        return { ...raced, invite: racedInvite };
      }
      tx.set(this.db.invites.doc(inviteId), invite);
      tx.set(autoRef, automation);
      return { ...automation, invite };
    });
    return created;
  }

  private async sendDelivery(id: string, force: boolean, allowUnknownDuplicate: boolean) {
    const autoRef = this.db.hostexBookingAutomations.doc(id);
    let delivery = (await autoRef.get()).data();
    if (!delivery) throw notFound("Hostex invite delivery not found");
    if (delivery.status === "sent" || delivery.status === "confirmed") return delivery;

    const reservation = await this.client.getReservation(delivery.reservationCode, delivery.stayCode);
    if (!reservation || reservation.status !== "accepted") {
      await this.cancelDelivery(delivery.stayCode, "Reservation is not accepted in Hostex");
      return (await autoRef.get()).data() ?? null;
    }
    await this.upsertAcceptedReservation(reservation);
    delivery = (await autoRef.get()).data();
    if (!delivery) throw notFound("Hostex invite delivery not found");

    const invite = (await this.db.invites.doc(delivery.inviteId).get()).data();
    if (!invite) throw notFound("Hostex invite not found");

    if (invite.status === "submitted") {
      const now = new Date().toISOString();
      await autoRef.update({ status: "skipped_submitted", lastError: null, updatedAt: now });
      return { ...delivery, status: "skipped_submitted" as const, lastError: null, updatedAt: now };
    }
    if (!force && !isDeliveryDue(invite.checkIn, delivery.dueAt, this.timeZone())) return delivery;
    if (!delivery.conversationId) {
      const now = new Date().toISOString();
      await autoRef.update({
        status: "blocked",
        lastError: "Hostex reservation has no conversation",
        updatedAt: now
      });
      return { ...delivery, status: "blocked" as const, lastError: "Hostex reservation has no conversation" };
    }

    const allowed = new Set<HostexDeliveryStatusValue>(AUTOMATIC_SENDABLE);
    if (force) allowed.add("blocked");
    if (allowUnknownDuplicate) allowed.add("unknown");

    const attemptId = randomUUID();
    const attemptStartedAt = new Date().toISOString();
    const claimed = await this.db.firestore.runTransaction(async (tx) => {
      const current = (await tx.get(autoRef)).data();
      if (!current || !allowed.has(current.status) || (!force && current.attempts >= 5)) return null;
      const nextAttempts = current.attempts + 1;
      tx.update(autoRef, {
        status: "sending",
        attempts: nextAttempts,
        lastAttemptAt: attemptStartedAt,
        nextAttemptAt: null,
        lastError: null,
        updatedAt: attemptStartedAt
      });
      const attemptDoc: HostexMessageDeliveryDoc = {
        id: attemptId,
        inviteId: current.inviteId,
        bookingId: current.bookingId,
        kind: "automated",
        conversationId: current.conversationId,
        status: "sending",
        attempts: 1,
        nextAttemptAt: null,
        lastAttemptAt: attemptStartedAt,
        sentAt: null,
        confirmedAt: null,
        requestId: null,
        lastError: null,
        createdAt: attemptStartedAt,
        updatedAt: attemptStartedAt
      };
      tx.set(this.db.hostexMessageDeliveries.doc(attemptId), attemptDoc);
      return { ...current, attempts: nextAttempts };
    });

    if (!claimed) return (await autoRef.get()).data() ?? null;

    const guestUrl = this.guestUrl(invite.publicToken);
    const firstName = firstNameFor(reservation.guest_name);
    const attemptRef = this.db.hostexMessageDeliveries.doc(attemptId);
    try {
      const result = await this.client.sendMessage(
        delivery.conversationId,
        DELIVERY_MESSAGE(firstName, guestUrl)
      );
      const sentAt = new Date().toISOString();
      const batch = this.db.firestore.batch();
      batch.update(autoRef, {
        status: "sent",
        sentAt,
        requestId: result.requestId,
        lastError: null,
        updatedAt: sentAt
      });
      batch.update(attemptRef, {
        status: "sent",
        sentAt,
        requestId: result.requestId,
        lastError: null,
        updatedAt: sentAt
      });
      await batch.commit();
      return (await autoRef.get()).data() ?? null;
    } catch (error) {
      const now = new Date().toISOString();
      if (error instanceof HostexUncertainSendError) {
        const batch = this.db.firestore.batch();
        batch.update(autoRef, { status: "unknown", lastError: error.message, updatedAt: now });
        batch.update(attemptRef, { status: "unknown", lastError: error.message, updatedAt: now });
        await batch.commit();
        return (await autoRef.get()).data() ?? null;
      }
      if (error instanceof HostexApiError && isRetryable(error)) {
        const retryAt = nextRetryAt(claimed.attempts, error.retryAfterSeconds);
        const retryAllowed =
          claimed.attempts < 5 && retryAt < endOfCheckInDay(invite.checkIn, this.timeZone());
        const status: HostexDeliveryStatusValue = retryAllowed ? "retry_wait" : "blocked";
        if (retryAllowed) await this.jobs?.wakeAt("hostex.deliveries", retryAt);
        const patch = {
          status,
          nextAttemptAt: retryAllowed ? retryAt.toISOString() : null,
          requestId: error.requestId,
          lastError: error.message,
          updatedAt: now
        };
        const batch = this.db.firestore.batch();
        batch.update(autoRef, patch);
        batch.update(attemptRef, patch);
        await batch.commit();
        return (await autoRef.get()).data() ?? null;
      }
      const patch = {
        status: "blocked" as const,
        requestId: error instanceof HostexApiError ? error.requestId : null,
        lastError: safeError(error),
        updatedAt: now
      };
      const batch = this.db.firestore.batch();
      batch.update(autoRef, patch);
      batch.update(attemptRef, patch);
      await batch.commit();
      return (await autoRef.get()).data() ?? null;
    }
  }

  private async reconcileConversation(conversationId: string) {
    const snap = await this.db.hostexBookingAutomations
      .where("conversationId", "==", conversationId)
      .get();
    for (const doc of snap.docs) {
      const d = doc.data();
      if (d.status === "sending" || d.status === "sent" || d.status === "unknown") {
        await this.reconcileDelivery(d.id, false);
      }
    }
  }

  private async reconcileDelivery(id: string, markUnknownWhenMissing: boolean) {
    const autoRef = this.db.hostexBookingAutomations.doc(id);
    const delivery = (await autoRef.get()).data();
    if (!delivery?.conversationId) return false;
    const invite = (await this.db.invites.doc(delivery.inviteId).get()).data();
    if (!invite) return false;

    const guestUrl = this.guestUrl(invite.publicToken);
    const conversation = await this.client.getConversation(delivery.conversationId);
    const found = conversation.messages.some(
      (message) => message.sender_role === "host" && message.content?.includes(guestUrl)
    );
    const attemptsSnap = await this.db.hostexMessageDeliveries
      .where("inviteId", "==", delivery.inviteId)
      .get();
    const automatedAttempts = attemptsSnap.docs
      .map((doc) => doc.data())
      .filter((d) => d.kind === "automated")
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    if (found) {
      const now = new Date().toISOString();
      const latest = automatedAttempts.find(
        (d) => d.status === "sending" || d.status === "sent" || d.status === "unknown"
      );
      const batch = this.db.firestore.batch();
      batch.update(autoRef, { status: "confirmed", confirmedAt: now, lastError: null, updatedAt: now });
      if (latest) {
        batch.update(this.db.hostexMessageDeliveries.doc(latest.id), {
          status: "confirmed",
          confirmedAt: now,
          lastError: null,
          updatedAt: now
        });
      }
      await batch.commit();
    } else if (markUnknownWhenMissing && delivery.status === "sending") {
      const now = new Date().toISOString();
      const lastError = "Hostex send was interrupted before its outcome was recorded";
      const latest = automatedAttempts.find((d) => d.status === "sending");
      const batch = this.db.firestore.batch();
      batch.update(autoRef, { status: "unknown", lastError, updatedAt: now });
      if (latest) {
        batch.update(this.db.hostexMessageDeliveries.doc(latest.id), {
          status: "unknown",
          lastError,
          updatedAt: now
        });
      }
      await batch.commit();
    }
    return found;
  }

  private async recoverStaleSending() {
    const staleBefore = new Date(Date.now() - 10 * 60_000).toISOString();
    const snap = await this.db.hostexBookingAutomations.where("status", "==", "sending").get();
    const stale = snap.docs
      .map((doc) => doc.data())
      .filter((d) => d.lastAttemptAt && d.lastAttemptAt < staleBefore)
      .slice(0, 10);
    for (const delivery of stale) await this.reconcileDelivery(delivery.id, true);
  }

  private async cancelDelivery(
    stayCode: string,
    reason: string,
    options?: { status?: string; cancelledAt?: string | null }
  ) {
    const bookingSnap = await this.db.bookings.where("stayCode", "==", stayCode).limit(1).get();
    if (bookingSnap.empty) return;
    const booking = bookingSnap.docs[0].data();
    const now = new Date().toISOString();
    const nextStatus = options?.status ?? "cancelled";
    const nextCancelledAt =
      options !== undefined
        ? (options.cancelledAt ?? (nextStatus === "cancelled" ? (booking.cancelledAt ?? now) : null))
        : (booking.cancelledAt ?? now);

    const [autoSnap, invitesSnap] = await Promise.all([
      this.db.hostexBookingAutomations.doc(booking.id).get(),
      this.db.invites.where("bookingId", "==", booking.id).get()
    ]);

    const batch = this.db.firestore.batch();
    batch.update(bookingSnap.docs[0].ref, {
      status: nextStatus,
      cancelledAt: nextCancelledAt,
      lastSyncedAt: now,
      updatedAt: now
    });
    if (autoSnap.exists) {
      batch.update(autoSnap.ref, {
        status: "cancelled",
        nextAttemptAt: null,
        lastError: reason,
        updatedAt: now
      });
    }
    for (const invDoc of invitesSnap.docs) {
      if (invDoc.data().status === "open") {
        batch.update(invDoc.ref, { expiresAt: now });
      }
    }
    await batch.commit();
  }

  private async claimWebhookEvent(): Promise<HostexWebhookEventDoc | null> {
    const nowIso = new Date().toISOString();
    const [pendingSnap, failedSnap] = await Promise.all([
      this.db.webhookEvents.where("status", "==", "pending").limit(20).get(),
      this.db.webhookEvents.where("status", "==", "failed").limit(20).get()
    ]);
    const candidates = [...pendingSnap.docs, ...failedSnap.docs]
      .map((doc) => doc.data())
      .filter((e) => e.attempts < 5 && (!e.nextAttemptAt || e.nextAttemptAt <= nowIso))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const candidate = candidates[0];
    if (!candidate) return null;

    const ref = this.db.webhookEvents.doc(candidate.id);
    return this.db.firestore.runTransaction(async (tx) => {
      const fresh = (await tx.get(ref)).data();
      if (!fresh || (fresh.status !== "pending" && fresh.status !== "failed")) return null;
      const nextAttempts = fresh.attempts + 1;
      tx.update(ref, { status: "processing", attempts: nextAttempts });
      return { ...fresh, status: "processing" as const, attempts: nextAttempts };
    });
  }

  private propertyId() {
    const value = Number(process.env.HOSTEX_PROPERTY_ID ?? "12684960");
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error("HOSTEX_PROPERTY_ID must be a positive integer");
    }
    return value;
  }

  private timeZone() {
    return process.env.HOSTEX_TIMEZONE?.trim() || "Asia/Manila";
  }

  private guestUrl(publicToken: string | null) {
    if (!publicToken) throw new Error("Hostex invite is missing its public token");
    const origin = process.env.PUBLIC_APP_URL?.trim();
    if (!origin) throw new Error("PUBLIC_APP_URL is required");
    return `${origin.replace(/\/+$/, "")}/invite/${publicToken}`;
  }

  private automationEnabled() {
    return process.env.ENABLE_HOSTEX_INVITE_AUTOMATION === "true";
  }
}

function isDeliveryDue(checkIn: string, dueAtIso: string, timeZone: string) {
  const now = new Date();
  return now >= new Date(dueAtIso) && now < endOfCheckInDay(checkIn, timeZone);
}

function bookingValues(reservation: HostexReservation, checkIn: string, checkOut: string, nowIso: string) {
  const guests = Array.isArray(reservation.guests)
    ? reservation.guests
        .map((guest) => sanitizeRecord(guest))
        .filter((guest): guest is Record<string, unknown> => guest !== null)
    : [];
  const primaryGuest = reservation.guests?.find((guest) => guest.is_booker) ?? reservation.guests?.[0];

  return {
    reservationCode: reservation.reservation_code,
    propertyId: reservation.property_id,
    channelType: reservation.channel_type,
    channelId: reservation.channel_id ?? null,
    listingId: reservation.listing_id ?? null,
    status: reservation.status,
    stayStatus: reservation.stay_status ?? null,
    guestName: stringValue(reservation.guest_name) ?? stringValue(primaryGuest?.name) ?? reservation.guest_name ?? null,
    guestEmail:
      stringValue(reservation.guest_email) ?? stringValue(primaryGuest?.email) ?? reservation.guest_email ?? null,
    guestPhone:
      stringValue(reservation.guest_phone) ?? stringValue(primaryGuest?.phone) ?? reservation.guest_phone ?? null,
    numberOfGuests: reservation.number_of_guests ?? null,
    numberOfAdults: reservation.number_of_adults ?? null,
    numberOfChildren: reservation.number_of_children ?? null,
    numberOfInfants: reservation.number_of_infants ?? null,
    numberOfPets: reservation.number_of_pets ?? null,
    conversationId: reservation.conversation_id ?? null,
    checkIn,
    checkOut,
    bookedAt: optionalIso(reservation.booked_at),
    cancelledAt: optionalIso(reservation.cancelled_at),
    hostexCreatedAt: optionalIso(reservation.created_at),
    creator: reservation.creator ?? null,
    rates: sanitizeRecord(reservation.rates),
    payment: sanitizeRecord(reservation.payment),
    checkInDetails: sanitizeRecord(reservation.check_in_details),
    remarks: reservation.remarks ?? null,
    channelRemarks: reservation.channel_remarks ?? null,
    tags: Array.isArray(reservation.tags)
      ? reservation.tags.filter((tag): tag is string => typeof tag === "string")
      : [],
    customChannel: sanitizeRecord(reservation.custom_channel),
    guests,
    customFields: sanitizeRecord(reservation.custom_fields),
    inReservationBox: typeof reservation.in_reservation_box === "boolean" ? reservation.in_reservation_box : null,
    additionalFees: Array.isArray(reservation.additional_fees)
      ? reservation.additional_fees
          .map((item) => sanitizeRecord(item))
          .filter((item): item is Record<string, unknown> => item !== null)
      : [],
    checkinGuideImages: Array.isArray(reservation.checkin_guide_images)
      ? reservation.checkin_guide_images
          .map((item) => sanitizeRecord(item))
          .filter((item): item is Record<string, unknown> => item !== null)
      : [],
    channelDetails: sanitizeRecord(reservation.channel_details),
    lastSyncedAt: nowIso,
    stayCode: reservation.stay_code
  };
}

function optionalIso(value: string | null | undefined) {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function minDate(first: string, second: string) {
  return first < second ? first : second;
}

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function firstNameFor(value?: string | null) {
  return value?.trim().split(/\s+/)[0] || "there";
}

function isRetryable(error: HostexApiError) {
  const code = Number(error.code);
  return code === 429 || code >= 500;
}

function nextRetryAt(attempts: number, retryAfterSeconds?: number) {
  const delaySeconds = retryAfterSeconds ?? Math.min(60 * 2 ** Math.max(attempts - 1, 0), 3600);
  return new Date(Date.now() + delaySeconds * 1000);
}

function safeError(error: unknown) {
  const message = error instanceof Error ? error.message : "Hostex request failed";
  return message.replace(/[A-Za-z0-9_-]{24,}/g, "[redacted]").slice(0, 500);
}

function secureEqual(left: string | undefined, right: string | undefined) {
  if (!left || !right) return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function stringValue(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function numberValue(value: unknown) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : null;
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return null;
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        const sanitized = sanitizeValue(item, depth + 1);
        return Array.isArray(sanitized) ? JSON.stringify(sanitized) : sanitized;
      })
      .filter((item) => item !== undefined);
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry === undefined) continue;
      const sanitized = sanitizeValue(entry, depth + 1);
      if (sanitized !== undefined) out[key] = sanitized;
    }
    return out;
  }
  return undefined;
}

function sanitizeRecord(value: unknown): Record<string, unknown> | null {
  const record = recordValue(value);
  if (!record) return null;
  return sanitizeValue(record) as Record<string, unknown>;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
}

function parseTimestamp(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value > 1e12 ? value : value * 1000);
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return new Date();
}
