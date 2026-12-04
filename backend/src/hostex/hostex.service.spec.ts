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
});
