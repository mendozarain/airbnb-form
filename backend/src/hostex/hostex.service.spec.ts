import { jest } from "@jest/globals";
import { createMemoryFirestoreDb } from "../db/firestore.mock.js";
import { HostexService } from "./hostex.service.js";

describe("HostexService", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env.HOSTEX_PROPERTY_ID = "12684960";
    process.env.HOSTEX_TIMEZONE = "Asia/Manila";
    process.env.PUBLIC_APP_URL = "https://cozy-d714.web.app";
    process.env.ENABLE_HOSTEX_INVITE_AUTOMATION = "true";
    process.env.HOSTEX_WEBHOOK_BOOTSTRAP_TOKEN = "bootstrap-secret";
    delete process.env.HOSTEX_WEBHOOK_SECRET;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("bootstraps and verifies webhook secrets, and deduplicates webhook payloads", async () => {
    const { db } = createMemoryFirestoreDb();
    const jobs = { enqueue: jest.fn<() => Promise<void>>().mockResolvedValue(undefined) };
    const service = new HostexService(db, {} as never, jobs as never);

    await expect(service.authenticateWebhook("hostex-secret-1", "wrong")).resolves.toBe("invalid");
    await expect(service.authenticateWebhook("hostex-secret-1", "bootstrap-secret")).resolves.toBe("verified");
    await expect(service.authenticateWebhook("hostex-secret-1", undefined)).resolves.toBe("verified");
    await expect(service.authenticateWebhook("other-secret", undefined)).resolves.toBe("invalid");

    const payload = {
      event: "reservation_created",
      reservation_code: "RES-1",
      stay_code: "STAY-1",
      property_id: 12684960,
      timestamp: "2026-12-04T08:00:00Z"
    };
    await expect(service.enqueueWebhook(payload)).resolves.toEqual({ ok: true, queued: true });
    await expect(service.enqueueWebhook(payload)).resolves.toEqual({ ok: true, duplicate: true });
    expect(jobs.enqueue).toHaveBeenCalledTimes(1);
  });

  it("processes reservation_created webhook into booking + invite + automation in Firestore", async () => {
    const { db } = createMemoryFirestoreDb();
    const client = {
      getReservation: jest.fn<() => Promise<unknown>>().mockResolvedValue({
        reservation_code: "RES-2",
        stay_code: "STAY-2",
        property_id: 12684960,
        channel_type: "airbnb",
        check_in_date: "2026-12-25",
        check_out_date: "2026-12-27",
        status: "accepted",
        guest_name: "Ana Cruz",
        number_of_guests: 3,
        conversation_id: "conv-2"
      })
    };
    const service = new HostexService(db, client as never);

    await service.enqueueWebhook({
      event: "reservation_created",
      reservation_code: "RES-2",
      stay_code: "STAY-2",
      property_id: 12684960,
      timestamp: "2026-12-04T08:00:00Z"
    });
    await service.processWebhookEvents();

    const bookings = (await db.bookings.get()).docs.map((d) => d.data());
    expect(bookings).toHaveLength(1);
    expect(bookings[0].stayCode).toBe("STAY-2");

    const autos = (await db.hostexBookingAutomations.get()).docs.map((d) => d.data());
    expect(autos).toHaveLength(1);
    expect(autos[0].status).toBe("scheduled");

    const invites = (await db.invites.get()).docs.map((d) => d.data());
    expect(invites).toHaveLength(1);
    expect(invites[0].expectedGuestCount).toBe(3);
  });

  it("handles reservation_cancelled and persists non-accepted bookings with full Hostex data without creating invites", async () => {
    const { db } = createMemoryFirestoreDb();
    const jobs = { enqueue: jest.fn<() => Promise<void>>().mockResolvedValue(undefined) };
    const client = {
      getReservation: jest.fn<() => Promise<unknown>>().mockResolvedValue({
        reservation_code: "0-HMKRJZBHMM-ijo00yw420",
        stay_code: "0-HMKRJZBHMM-ijo00yw420",
        property_id: 12684960,
        channel_type: "airbnb",
        channel_id: "HMKRJZBHMM",
        listing_id: "1659842633688681776",
        check_in_date: "2026-12-13",
        check_out_date: "2026-12-15",
        status: "cancelled",
        stay_status: null,
        guest_name: "",
        guest_email: "",
        guest_phone: "",
        number_of_guests: 5,
        number_of_adults: 4,
        number_of_children: 1,
        number_of_infants: 1,
        number_of_pets: 0,
        booked_at: "2026-12-03T13:22:51+00:00",
        created_at: "2026-12-03T13:17:31+00:00",
        cancelled_at: "2026-12-04T13:23:00+00:00",
        creator: "System",
        conversation_id: "0-2749117434",
        rates: { total_rate: { currency: "PHP", amount: 0 } },
        payment: { currency: "PHP", total_amount: 0, status: "unreceived" },
        check_in_details: { lock_code_visible_after: "12:00" },
        remarks: "Guest cancelled",
        channel_remarks: "Strict policy",
        tags: ["repeat"],
        custom_channel: { id: 1, name: "Airbnb" },
        guests: [{ id: 96257842, name: "Halima", phone: "+639001234567", email: "halima@example.com", is_booker: true }],
        in_reservation_box: false,
        additional_fees: [{ name: "Cleaning", amount: 500 }],
        channel_details: { airbnb: { cancellation_policy_category: "strict" } }
      })
    };
    const service = new HostexService(db, client as never, jobs as never);

    await expect(
      service.enqueueWebhook({
        event: "reservation_cancelled",
        reservation_code: "0-HMKRJZBHMM-ijo00yw420",
        stay_code: "0-HMKRJZBHMM-ijo00yw420",
        property_id: 12684960,
        timestamp: "2026-12-04T13:23:03Z"
      })
    ).resolves.toEqual({ ok: true, queued: true });
    expect(jobs.enqueue).toHaveBeenCalledWith("hostex.webhooks");

    await service.processWebhookEvents();

    const bookings = (await db.bookings.get()).docs.map((d) => d.data());
    expect(bookings).toHaveLength(1);
    expect(bookings[0]).toMatchObject({
      reservationCode: "0-HMKRJZBHMM-ijo00yw420",
      status: "cancelled",
      cancelledAt: "2026-12-04T13:23:00.000Z",
      hostexCreatedAt: "2026-12-03T13:17:31.000Z",
      guestName: "Halima",
      guestEmail: "halima@example.com",
      guestPhone: "+639001234567",
      numberOfInfants: 1,
      numberOfPets: 0,
      creator: "System",
      remarks: "Guest cancelled",
      channelRemarks: "Strict policy",
      tags: ["repeat"],
      inReservationBox: false,
      rates: { total_rate: { currency: "PHP", amount: 0 } },
      payment: { currency: "PHP", total_amount: 0, status: "unreceived" },
      channelDetails: { airbnb: { cancellation_policy_category: "strict" } }
    });
    expect(bookings[0].guests).toHaveLength(1);
    expect((await db.invites.get()).docs).toHaveLength(0);
    expect((await db.hostexBookingAutomations.get()).docs).toHaveLength(0);
  });

  it("preserves exact non-accepted status (e.g. wait_pay) and cancels existing invite automations", async () => {
    const { db } = createMemoryFirestoreDb();
    const client = {
      getReservation: jest
        .fn<() => Promise<unknown>>()
        .mockResolvedValueOnce({
          reservation_code: "RES-3",
          stay_code: "STAY-3",
          property_id: 12684960,
          channel_type: "airbnb",
          check_in_date: "2026-12-25",
          check_out_date: "2026-12-27",
          status: "accepted",
          guest_name: "Bea Cruz",
          conversation_id: "conv-3"
        })
        .mockResolvedValueOnce({
          reservation_code: "RES-3",
          stay_code: "STAY-3",
          property_id: 12684960,
          channel_type: "airbnb",
          check_in_date: "2026-12-25",
          check_out_date: "2026-12-27",
          status: "wait_pay",
          guest_name: "Bea Cruz",
          conversation_id: "conv-3"
        })
    };
    const service = new HostexService(db, client as never);

    await service.enqueueWebhook({
      event: "reservation_created",
      reservation_code: "RES-3",
      stay_code: "STAY-3",
      timestamp: "2026-12-05T01:00:00Z"
    });
    await service.processWebhookEvents();

    await service.enqueueWebhook({
      event: "reservation_updated",
      reservation_code: "RES-3",
      stay_code: "STAY-3",
      timestamp: "2026-12-05T02:00:00Z"
    });
    await service.processWebhookEvents();

    const booking = (await db.bookings.get()).docs[0].data();
    expect(booking.status).toBe("wait_pay");
    expect(booking.cancelledAt).toBeNull();
    const auto = (await db.hostexBookingAutomations.get()).docs[0].data();
    expect(auto.status).toBe("cancelled");
  });

  it("records all non-reservation webhook events with full payload and avoids false dedupe collisions", async () => {
    const { db } = createMemoryFirestoreDb();
    const jobs = { enqueue: jest.fn<() => Promise<void>>().mockResolvedValue(undefined) };
    const service = new HostexService(db, {} as never, jobs as never);

    const cal1 = {
      event: "listing_calendar_updated",
      property_id: 12684960,
      listing_id: "L-1",
      dates: ["2026-12-24"],
      timestamp: "2026-12-06T00:00:00Z"
    };
    const cal2 = {
      event: "listing_calendar_updated",
      property_id: 12684960,
      listing_id: "L-2",
      dates: ["2026-12-25"],
      timestamp: "2026-12-06T00:00:00Z"
    };
    const txEvent = {
      event_type: "transaction_created",
      event_id: "01HTX123",
      timestamp: "2026-12-06T01:00:00Z",
      data: { property_id: 12684960, amount: 2500, currency: "PHP" }
    };

    await expect(service.enqueueWebhook(cal1)).resolves.toEqual({ ok: true, recorded: true });
    await expect(service.enqueueWebhook(cal1)).resolves.toEqual({ ok: true, duplicate: true });
    await expect(service.enqueueWebhook(cal2)).resolves.toEqual({ ok: true, recorded: true });
    await expect(service.enqueueWebhook(txEvent)).resolves.toEqual({ ok: true, recorded: true });
    await expect(service.enqueueWebhook({ ...txEvent, data: { retry: true } })).resolves.toEqual({
      ok: true,
      duplicate: true
    });
    expect(jobs.enqueue).not.toHaveBeenCalled();

    const docs = (await db.webhookEvents.get()).docs.map((d) => d.data());
    expect(docs).toHaveLength(3);
    expect(docs.every((d) => d.status === "processed")).toBe(true);
    const txDoc = docs.find((d) => d.event === "transaction_created");
    expect(txDoc?.eventId).toBe("01HTX123");
    expect(txDoc?.propertyId).toBe(12684960);
    expect(txDoc?.payload).toMatchObject({ event_type: "transaction_created", data: { amount: 2500 } });
  });

  it("syncs reservations when webhook omits stay_code or nests fields under data, and chains bursts > 10", async () => {
    const { db } = createMemoryFirestoreDb();
    const jobs = { enqueue: jest.fn<() => Promise<void>>().mockResolvedValue(undefined) };
    const client = {
      getReservationsByCode: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([
        {
          reservation_code: "RES-MULTI",
          stay_code: "STAY-MULTI-1",
          property_id: 12684960,
          channel_type: "booking.com",
          check_in_date: "2026-12-28",
          check_out_date: "2026-12-29",
          status: "accepted",
          guest_name: "Carlo Reyes"
        }
      ])
    };
    const service = new HostexService(db, client as never, jobs as never);

    await service.enqueueWebhook({
      event_type: "reservation_updated",
      timestamp: "2026-12-06T03:00:00Z",
      data: { reservation_code: "RES-MULTI", property_id: 12684960 }
    });
    await service.processWebhookEvents();

    expect(client.getReservationsByCode).toHaveBeenCalledWith("RES-MULTI");
    expect((await db.bookings.get()).docs.map((d) => d.data().stayCode)).toEqual(["STAY-MULTI-1"]);

    // Burst of 12 message webhooks should process 10 and re-enqueue for the remaining 2
    jobs.enqueue.mockClear();
    for (let i = 0; i < 12; i += 1) {
      await service.enqueueWebhook({
        event: "message_created",
        conversation_id: `conv-${i}`,
        message_id: `msg-${i}`,
        timestamp: `2026-12-06T04:00:${String(i).padStart(2, "0")}Z`
      });
    }
    jobs.enqueue.mockClear();
    await service.processWebhookEvents();
    expect(jobs.enqueue).toHaveBeenCalledWith("hostex.webhooks");

    const statuses = (await db.webhookEvents.get()).docs.map((d) => d.data().status);
    expect(statuses.filter((s) => s === "pending")).toHaveLength(2);
  });

  it("reconciles upcoming bookings without sending messages when invite automation is paused", async () => {
    process.env.ENABLE_HOSTEX_INVITE_AUTOMATION = "false";
    const { db } = createMemoryFirestoreDb();
    const client = {
      listReservations: jest.fn<(input: Record<string, unknown>) => Promise<unknown[]>>().mockResolvedValue([
        {
          reservation_code: "RES-PAUSED",
          stay_code: "STAY-PAUSED",
          property_id: 12684960,
          channel_type: "airbnb",
          check_in_date: "2026-12-06",
          check_out_date: "2026-12-07",
          status: "accepted",
          guest_name: "Paused Guest",
          conversation_id: "conv-paused"
        }
      ]),
      sendMessage: jest.fn()
    };
    const service = new HostexService(db, client as never);

    await service.scheduledReservationSync();

    expect(client.listReservations).toHaveBeenCalledWith(
      expect.objectContaining({ propertyId: 12684960 })
    );
    expect(client.listReservations.mock.calls[0][0]).not.toHaveProperty("status");
    expect(client.sendMessage).not.toHaveBeenCalled();
    expect((await db.bookings.get()).docs.map((d) => d.data().stayCode)).toEqual(["STAY-PAUSED"]);
  });
});
