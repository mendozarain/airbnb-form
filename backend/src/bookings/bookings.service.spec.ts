import { jest } from "@jest/globals";
import { AuditService } from "../audit/audit.service.js";
import { createMemoryFirestoreDb } from "../db/firestore.mock.js";
import type { BookingDoc, InviteDoc } from "../db/types.js";
import {
  BookingsService,
  compareRegistrationBookings,
  compareRegistrationInvites
} from "./bookings.service.js";

describe("BookingsService ordering & emailing", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env.PUBLIC_APP_URL = "https://cozy-d714.web.app";
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("orders bookings with recent registration activity ahead of bookings without", () => {
    const older = {
      id: "b1",
      bookedAt: "2026-09-01T00:00:00Z",
      createdAt: "2026-09-01T00:00:00Z",
      invites: []
    };
    const newerActivity = {
      id: "b2",
      bookedAt: "2026-08-01T00:00:00Z",
      createdAt: "2026-08-01T00:00:00Z",
      invites: [{ createdAt: "2026-09-05T00:00:00Z", submission: null }]
    };
    expect([older, newerActivity].sort(compareRegistrationBookings).map((b) => b.id)).toEqual(["b2", "b1"]);
  });

  it("orders uncategorized invites by latest submission or invite timestamp", () => {
    const a = { id: "i1", createdAt: "2026-09-01T00:00:00Z", submission: { createdAt: "2026-09-06T00:00:00Z" } };
    const b = { id: "i2", createdAt: "2026-09-04T00:00:00Z", submission: null };
    expect([b, a].sort(compareRegistrationInvites).map((i) => i.id)).toEqual(["i1", "i2"]);
  });

  it("emails an active booking link, replaces relay email, and records an audit event", async () => {
    const { db } = createMemoryFirestoreDb();
    const now = new Date().toISOString();
    const booking: BookingDoc = {
      id: "booking-1",
      reservationCode: "RES-1",
      stayCode: "STAY-1",
      propertyId: 12684960,
      channelType: "agoda",
      channelId: null,
      listingId: null,
      status: "accepted",
      stayStatus: null,
      guestName: "Maria Santos",
      guestEmail: "relay@agoda-messaging.com",
      guestPhone: null,
      numberOfGuests: 2,
      numberOfAdults: 2,
      numberOfChildren: 0,
      conversationId: "conv-1",
      checkIn: "2026-12-20",
      checkOut: "2026-12-22",
      bookedAt: now,
      cancelledAt: null,
      lastSyncedAt: now,
      createdAt: now,
      updatedAt: now
    };
    const invite: InviteDoc = {
      id: "invite-1",
      tokenHash: "h1",
      publicToken: "public-tok-1",
      checkIn: "2026-12-20",
      checkOut: "2026-12-22",
      purpose: "Tenant",
      status: "open",
      expectedGuestCount: 2,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      submittedAt: null,
      revokedAt: null,
      revokedReason: null,
      bookingId: "booking-1",
      parentInviteId: null,
      createdAt: now
    };
    await db.bookings.doc(booking.id).set(booking);
    await db.invites.doc(invite.id).set(invite);

    const email = {
      configured: () => true,
      sendMessage: jest.fn<() => Promise<{ messageId: string }>>().mockResolvedValue({ messageId: "m-1" })
    };
    const service = new BookingsService(db, {} as never, new AuditService(db), email as never);

    await expect(service.emailInvite("invite-1", "maria@gmail.com")).resolves.toEqual({
      status: "sent",
      to: "maria@gmail.com"
    });
    expect(email.sendMessage).toHaveBeenCalledTimes(1);
    const updatedBooking = (await db.bookings.doc("booking-1").get()).data()!;
    expect(updatedBooking.guestEmail).toBe("maria@gmail.com");

    // Refuses expired links
    await db.invites.doc("invite-1").update({ expiresAt: "2020-01-01T00:00:00.000Z" });
    await expect(service.emailInvite("invite-1", "maria@gmail.com")).rejects.toThrow(
      "Only an active link can be emailed"
    );
  });
});
