import { jest } from "@jest/globals";
import { createMemoryFirestoreDb } from "../db/firestore.mock.js";
import type { BookingDoc, InviteDoc, SubmissionDoc } from "../db/types.js";
import { HostexApiError, HostexUncertainSendError } from "../hostex/hostex.client.js";
import { EntrancePassChatService, entrancePassMessage } from "./entrance-pass-chat.service.js";

const resolved = <T>(value: T) => jest.fn<(...args: unknown[]) => Promise<T>>().mockResolvedValue(value);

async function fixture() {
  const { db } = createMemoryFirestoreDb();
  const now = "2026-09-11T01:00:00.000Z";
  const booking: BookingDoc = {
    id: "booking-1",
    reservationCode: "RES-1",
    stayCode: "STAY-1",
    propertyId: 12684960,
    channelType: "airbnb",
    channelId: null,
    listingId: null,
    status: "accepted",
    stayStatus: null,
    guestName: "Tenant",
    guestEmail: "tenant@example.com",
    guestPhone: null,
    numberOfGuests: 2,
    numberOfAdults: 2,
    numberOfChildren: 0,
    conversationId: "tenant-chat",
    checkIn: "2026-09-11",
    checkOut: "2026-09-13",
    bookedAt: now,
    cancelledAt: null,
    lastSyncedAt: now,
    createdAt: now,
    updatedAt: now
  };
  const invite: InviteDoc = {
    id: "invite-1",
    tokenHash: "hash-1",
    publicToken: "tok-1",
    checkIn: "2026-09-11",
    checkOut: "2026-09-13",
    purpose: "Visitor of Tenant",
    status: "submitted",
    expectedGuestCount: 1,
    expiresAt: "2026-09-20T00:00:00.000Z",
    submittedAt: now,
    revokedAt: null,
    revokedReason: null,
    bookingId: "booking-1",
    parentInviteId: null,
    createdAt: now
  };
  const submission: SubmissionDoc = {
    id: "submission-1",
    inviteId: "invite-1",
    bookingId: "booking-1",
    guestEmail: "visitor@example.com",
    buildingCode: "D",
    unitNumber: "714",
    checkIn: "2026-09-11",
    checkOut: "2026-09-13",
    purpose: "Visitor of Tenant",
    ownerName: "Owner",
    ownerContact: "0900",
    status: "submitted",
    createdAt: now,
    updatedAt: now,
    guests: [],
    aiReview: null,
    runs: [],
    chatDeliveries: []
  };
  await db.bookings.doc(booking.id).set(booking);
  await db.invites.doc(invite.id).set(invite);
  await db.submissions.doc(submission.id).set(submission);

  const hostex = {
    sendMessage: resolved({ requestId: "request-1" }),
    getConversation: resolved({
      id: "tenant-chat",
      messages: [
        {
          id: "old-message",
          sender_role: "host",
          content: entrancePassMessage("Visitor of Tenant", "visitor@example.com"),
          created_at: "2026-09-10T00:00:00Z"
        }
      ]
    })
  };
  return { service: new EntrancePassChatService(db, hostex as never), db, hostex };
}

describe("entrance pass chat", () => {
  it("uses the agreed wording without revealing addresses", () => {
    expect(entrancePassMessage("Tenant", "a@example.com")).toBe(
      "We’ve sent your check-in instructions and registration form (entrance pass) to your email. Please check your inbox and spam/junk folder."
    );
    expect(entrancePassMessage("Viewing", "a@example.com")).toContain(
      "directions for your upcoming visit to your email"
    );
    expect(entrancePassMessage("Visitor of Tenant", " A@Example.com ", "a@example.com")).toContain(
      "directions to your email"
    );
    for (const tenant of [undefined, null, "different@example.com"]) {
      const message = entrancePassMessage("Visitor of Tenant", "a@example.com", tenant);
      expect(message).toContain("email address they entered in the form");
      expect(message).not.toContain("a@example.com");
    }
  });

  it("prepares, marks sent, and sends a confirmation once", async () => {
    const { service, hostex, db } = await fixture();
    const prepared = await service.prepare("submission-1");
    expect(prepared.id).toBeTruthy();
    await service.emailSent("submission-1", prepared.id!);

    expect(hostex.sendMessage).toHaveBeenCalledTimes(1);
    const sub = (await db.submissions.doc("submission-1").get()).data()!;
    expect(sub.chatDeliveries[0].status).toBe("sent");

    await service.processQueue();
    expect(hostex.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("blocks a missing booking conversation before creating a delivery", async () => {
    const { service, db } = await fixture();
    await db.bookings.doc("booking-1").update({ conversationId: null });
    await expect(service.prepare("submission-1")).rejects.toThrow("Email blocked");
  });

  it("skips platform chat without blocking email for manual direct bookings", async () => {
    const { service, db } = await fixture();
    await db.bookings.doc("booking-1").update({ channelType: "direct", conversationId: null });
    await expect(service.prepare("submission-1")).resolves.toEqual({
      id: null,
      submissionId: "submission-1"
    });
    const sub = (await db.submissions.doc("submission-1").get()).data()!;
    expect(sub.chatDeliveries).toEqual([]);
  });

  it("does not send chat for failed email", async () => {
    const { service, hostex, db } = await fixture();
    const prepared = await service.prepare("submission-1");
    expect(prepared.id).toBeTruthy();
    await service.emailFailed("submission-1", prepared.id!);
    expect(hostex.sendMessage).not.toHaveBeenCalled();
    const sub = (await db.submissions.doc("submission-1").get()).data()!;
    expect(sub.chatDeliveries[0].status).toBe("email_failed");
  });

  it.each([false, true])(
    "keeps chat failure separate from accepted email (uncertain: %s)",
    async (uncertain) => {
      const { service, hostex, db } = await fixture();
      hostex.sendMessage.mockRejectedValue(
        uncertain ? new HostexUncertainSendError(new Error("timeout")) : new HostexApiError("denied", 403)
      );
      const prepared = await service.prepare("submission-1");
      expect(prepared.id).toBeTruthy();
      await expect(service.emailSent("submission-1", prepared.id!)).resolves.toBeUndefined();
      const sub = (await db.submissions.doc("submission-1").get()).data()!;
      expect(sub.chatDeliveries[0].status).toBe(uncertain ? "unknown" : "failed");
    }
  );
});
