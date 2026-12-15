import { randomUUID } from "node:crypto";
import { isDirectBooking } from "@cozy-d-714/shared";
import { conflict, notFound } from "../common/errors.js";
import type { FirestoreDb } from "../db/firestore.js";
import type { EntrancePassDeliveryEmbedded } from "../db/types.js";
import { HostexApiError, type HostexClient } from "../hostex/hostex.client.js";
import type { JobDispatcher } from "../jobs/job.dispatcher.js";

export function entrancePassMessage(purpose: string, recipient: string, tenantEmail?: string | null) {
  const inbox = "Please check your inbox and spam/junk folder.";
  if (purpose === "Tenant") {
    return `We’ve sent your check-in instructions and registration form (entrance pass) to your email. ${inbox}`;
  }
  if (purpose === "Viewing") {
    return `We’ve sent your registration form (entrance pass) and directions for your upcoming visit to your email. ${inbox}`;
  }
  if (tenantEmail && recipient.trim().toLowerCase() === tenantEmail.trim().toLowerCase()) {
    return `We’ve sent your visitor’s registration form (entrance pass) and directions to your email. ${inbox}`;
  }
  return "We’ve sent your visitor’s registration form (entrance pass) and directions to the email address they entered in the form. Please ask them to check their inbox and spam/junk folder.";
}

export class EntrancePassChatService {
  constructor(
    private readonly db: FirestoreDb,
    private readonly hostex: HostexClient,
    private readonly jobs?: JobDispatcher
  ) {}

  async prepare(submissionId: string) {
    const subRef = this.db.submissions.doc(submissionId);
    const submission = (await subRef.get()).data();
    if (!submission) throw notFound("Submission not found");

    const invite = (await this.db.invites.doc(submission.inviteId).get()).data();
    const bookingId = submission.bookingId ?? invite?.bookingId ?? null;
    const booking = bookingId ? (await this.db.bookings.doc(bookingId).get()).data() : undefined;
    if (booking && isDirectBooking(booking.channelType) && !booking.conversationId) {
      return { id: null, submissionId };
    }
    if (!booking?.conversationId) {
      throw conflict(
        "Email blocked: link this registration to its booking with a platform conversation, then retry email."
      );
    }

    if ((submission.chatDeliveries ?? []).some((d) => d.status === "waiting_email")) {
      throw conflict(
        "A previous email outcome was not recorded. Check email provider history before sending another email."
      );
    }

    let tenantEmail: string | null = null;
    if (submission.purpose === "Visitor of Tenant") {
      const bookingSubsSnap = await this.db.submissions.where("bookingId", "==", booking.id).get();
      const latestTenant = bookingSubsSnap.docs
        .map((doc) => doc.data())
        .filter((s) => s.purpose === "Tenant")
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))[0];
      tenantEmail = latestTenant?.guestEmail ?? null;
    }

    const delivery: EntrancePassDeliveryEmbedded = {
      id: randomUUID(),
      conversationId: booking.conversationId,
      recipient: submission.guestEmail,
      message: entrancePassMessage(submission.purpose, submission.guestEmail, tenantEmail),
      status: "waiting_email",
      emailSentAt: null,
      sentAt: null,
      lastAttemptAt: null,
      baselineMessageIds: [],
      confirmedMessageId: null,
      lastError: null,
      createdAt: new Date().toISOString()
    };

    await this.db.firestore.runTransaction(async (tx) => {
      const fresh = (await tx.get(subRef)).data();
      if (!fresh) throw notFound("Submission not found");
      if ((fresh.chatDeliveries ?? []).some((d) => d.status === "waiting_email")) {
        throw conflict(
          "A previous email outcome was not recorded. Check email provider history before sending another email."
        );
      }
      tx.update(subRef, {
        chatDeliveries: [...(fresh.chatDeliveries ?? []), delivery],
        updatedAt: new Date().toISOString()
      });
    });

    return { id: delivery.id, submissionId };
  }

  async emailFailed(submissionId: string, id: string) {
    await this.updateDelivery(submissionId, id, (d) => ({
      ...d,
      status: "email_failed",
      lastError: "Email failed; no chat confirmation sent."
    }));
  }

  // Email is already accepted. Never propagate chat/storage errors into email retry handling.
  async emailSent(submissionId: string, id: string) {
    try {
      const ready = await this.db.firestore.runTransaction(async (tx) => {
        const ref = this.db.submissions.doc(submissionId);
        const sub = (await tx.get(ref)).data();
        if (!sub) return false;
        const idx = (sub.chatDeliveries ?? []).findIndex(
          (d) => d.id === id && d.status === "waiting_email" && d.emailSentAt === null
        );
        if (idx < 0) return false;
        const list = [...sub.chatDeliveries];
        const now = new Date().toISOString();
        list[idx] = { ...list[idx], status: "queued", emailSentAt: now };
        tx.update(ref, { chatDeliveries: list, updatedAt: now });
        return true;
      });
      if (ready) await this.send(submissionId, id);
    } catch {
      console.error(`[EntrancePassChatService] Could not finish chat confirmation ${id}`);
      await this.jobs?.enqueue("chat.queue", { delaySeconds: 60 });
    }
  }

  async processQueue() {
    const snap = await this.db.submissions.get();
    const staleCutoff = new Date(Date.now() - 10 * 60_000).toISOString();
    const queued: Array<{ submissionId: string; deliveryId: string; createdAt: string }> = [];

    for (const doc of snap.docs) {
      const sub = doc.data();
      const deliveries = sub.chatDeliveries ?? [];
      let changed = false;
      const updated = deliveries.map((d) => {
        if (d.status === "sending" && d.lastAttemptAt && d.lastAttemptAt < staleCutoff) {
          changed = true;
          return {
            ...d,
            status: "unknown",
            lastError: "Chat send was interrupted. Check delivery before retrying."
          };
        }
        if (d.status === "queued" && d.emailSentAt) {
          queued.push({ submissionId: sub.id, deliveryId: d.id, createdAt: d.createdAt });
        }
        return d;
      });
      if (changed) {
        await doc.ref.update({ chatDeliveries: updated, updatedAt: new Date().toISOString() });
      }
    }

    queued.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    for (const item of queued.slice(0, 20)) {
      await this.send(item.submissionId, item.deliveryId).catch(() =>
        console.error(`[EntrancePassChatService] Could not process chat ${item.deliveryId}`)
      );
    }
  }

  async retry(submissionId: string, id: string) {
    const delivery = await this.get(submissionId, id);
    if (delivery.status !== "failed") {
      throw conflict("Only a confirmed chat failure can be retried. Check unknown delivery first.");
    }
    return this.send(submissionId, id, true);
  }

  async reconcile(submissionId: string, id: string) {
    const delivery = await this.get(submissionId, id);
    if (delivery.status !== "unknown") return { status: delivery.status };

    const allSubs = await this.db.submissions.get();
    const allDeliveries = allSubs.docs.flatMap((doc) => doc.data().chatDeliveries ?? []);
    const attemptFloor = delivery.lastAttemptAt ?? delivery.createdAt;
    const overlap = allDeliveries.some(
      (other) =>
        other.id !== id &&
        other.conversationId === delivery.conversationId &&
        other.message === delivery.message &&
        (other.status === "sending" ||
          other.status === "unknown" ||
          (other.sentAt !== null && other.sentAt >= attemptFloor))
    );
    if (overlap) return { status: "unknown" };

    const conversation = await this.hostex.getConversation(delivery.conversationId);
    const match = conversation.messages.find(
      (message) =>
        message.sender_role === "host" &&
        message.id &&
        !delivery.baselineMessageIds.includes(message.id) &&
        message.content === delivery.message &&
        message.created_at &&
        delivery.lastAttemptAt &&
        new Date(message.created_at).getTime() >=
          Math.floor(new Date(delivery.lastAttemptAt).getTime() / 1000) * 1000
    );
    if (match?.id) {
      const used = allDeliveries.some((d) => d.confirmedMessageId === match.id);
      if (!used) {
        await this.updateDelivery(submissionId, id, (d) =>
          d.status === "unknown"
            ? {
                ...d,
                status: "confirmed",
                confirmedMessageId: match.id!,
                sentAt: new Date(match.created_at!).toISOString(),
                lastError: null
              }
            : d
        );
        return { status: "confirmed" };
      }
    }
    return { status: "unknown" };
  }

  private async get(submissionId: string, id: string) {
    const sub = (await this.db.submissions.doc(submissionId).get()).data();
    const delivery = sub?.chatDeliveries?.find((d) => d.id === id);
    if (!delivery) throw notFound("Chat delivery not found");
    return delivery;
  }

  private async send(submissionId: string, id: string, retry = false) {
    const ref = this.db.submissions.doc(submissionId);
    const claimed = await this.db.firestore.runTransaction(async (tx) => {
      const sub = (await tx.get(ref)).data();
      if (!sub) return null;
      const idx = (sub.chatDeliveries ?? []).findIndex(
        (d) => d.id === id && d.status === (retry ? "failed" : "queued") && d.emailSentAt !== null
      );
      if (idx < 0) return null;
      const list = [...sub.chatDeliveries];
      const now = new Date().toISOString();
      list[idx] = { ...list[idx], status: "sending", lastAttemptAt: now, lastError: null };
      tx.update(ref, { chatDeliveries: list, updatedAt: now });
      return list[idx];
    });
    if (!claimed) return { status: "already_claimed" };

    let attempted = false;
    try {
      const conversation = await this.hostex.getConversation(claimed.conversationId);
      const baselineMessageIds = conversation.messages.flatMap((m) => (m.id ? [m.id] : []));
      await this.updateDelivery(submissionId, id, (d) => ({ ...d, baselineMessageIds }));
      attempted = true;
      await this.hostex.sendMessage(claimed.conversationId, claimed.message);
      await this.updateDelivery(submissionId, id, (d) => ({
        ...d,
        status: "sent",
        sentAt: new Date().toISOString(),
        lastError: null
      }));
      return { status: "sent" };
    } catch (error) {
      const status = attempted && !(error instanceof HostexApiError) ? "unknown" : "failed";
      await this.updateDelivery(submissionId, id, (d) => ({
        ...d,
        status,
        lastError:
          status === "unknown"
            ? "Chat delivery is uncertain. Check delivery before retrying."
            : "Platform chat failed. Retry chat to send the confirmation without resending the email."
      }));
      return { status };
    }
  }

  private async updateDelivery(
    submissionId: string,
    id: string,
    updater: (delivery: EntrancePassDeliveryEmbedded) => EntrancePassDeliveryEmbedded
  ) {
    const ref = this.db.submissions.doc(submissionId);
    await this.db.firestore.runTransaction(async (tx) => {
      const sub = (await tx.get(ref)).data();
      if (!sub) return;
      const idx = (sub.chatDeliveries ?? []).findIndex((d) => d.id === id);
      if (idx < 0) return;
      const list = [...sub.chatDeliveries];
      list[idx] = updater(list[idx]);
      tx.update(ref, { chatDeliveries: list, updatedAt: new Date().toISOString() });
    });
  }
}
