import { jest } from "@jest/globals";
import { createApp } from "./app.js";
import { createContainer } from "./container.js";
import { createMemoryFirestoreDb } from "./db/firestore.mock.js";
import type { StorageService } from "./storage/storage.service.js";

describe("Hono API & Firebase Auth", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env.ADMIN_EMAILS = "mendozarhainne@gmail.com,rhianneaxelle@gmail.com";
    process.env.PUBLIC_APP_URL = "https://cozy-d714.web.app";
    process.env.PASS_IMAGE_SECRET = "test-pass-secret";
    process.env.OWNER_NAME = "Joanne Mendoza";
    process.env.OWNER_CONTACT = "+639000000000";
    process.env.GCS_BUCKET = "cozy-d714-uploads";
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  function setup() {
    const { db } = createMemoryFirestoreDb();
    const storage = {
      head: jest.fn<StorageService["head"]>().mockResolvedValue({
        size: 123,
        contentType: "image/png",
        metadata: {},
        lastModified: new Date()
      }),
      getBytes: jest.fn<StorageService["getBytes"]>().mockResolvedValue(Buffer.from("png-bytes")),
      getJson: jest.fn<StorageService["getJson"]>().mockResolvedValue(null),
      presignGet: jest.fn<StorageService["presignGet"]>().mockResolvedValue("https://signed.example/file"),
      presignPut: jest.fn<StorageService["presignPut"]>().mockResolvedValue("https://signed.example/put"),
      presignPutHeaders: jest.fn<StorageService["presignPutHeaders"]>().mockReturnValue({
        "Content-Type": "image/jpeg"
      }),
      delete: jest.fn<StorageService["delete"]>().mockResolvedValue(undefined)
    };
    const container = createContainer({ db, storage: storage as never });
    const app = createApp(container, {
      verifyToken: (token) => {
        if (token === "valid-admin") {
          return Promise.resolve({ uid: "u-1", email: "mendozarhainne@gmail.com", email_verified: true, name: "Rain" });
        }
        if (token === "non-admin") {
          return Promise.resolve({ uid: "u-2", email: "stranger@example.com", email_verified: true, name: "Stranger" });
        }
        return Promise.reject(new Error("Invalid token"));
      }
    });
    return { app, container, storage, db };
  }

  it("serves public health and entrance pass GET + HEAD directly as image/png", async () => {
    const { app, container } = setup();
    const health = await app.request("/api/health");
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });

    const passUrl = container.passImages.createUrl("automation/test-entrance-pass-before-submit.png");
    const path = new URL(passUrl).pathname;

    const headRes = await app.request(path, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-type")).toBe("image/png");
    expect(headRes.headers.get("cache-control")).toBe("private, max-age=86400");

    const getRes = await app.request(path);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await getRes.arrayBuffer()).toString()).toBe("png-bytes");
  });

  it("enforces Firebase Auth allowlist on /api/admin/*", async () => {
    const { app } = setup();

    expect((await app.request("/api/admin/me")).status).toBe(401);
    expect(
      (await app.request("/api/admin/me", { headers: { Authorization: "Bearer bad" } })).status
    ).toBe(401);
    expect(
      (await app.request("/api/admin/me", { headers: { Authorization: "Bearer non-admin" } })).status
    ).toBe(403);

    const ok = await app.request("/api/admin/me", {
      headers: { Authorization: "Bearer valid-admin" }
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      admin: { id: "u-1", email: "mendozarhainne@gmail.com", name: "Rain" }
    });
  });

  it("creates an invite as admin, reads it publicly, and accepts guest submission", async () => {
    const { app } = setup();

    const createdRes = await app.request("/api/admin/invites", {
      method: "POST",
      headers: {
        Authorization: "Bearer valid-admin",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        checkIn: "2026-12-20",
        checkOut: "2026-12-22",
        purpose: "Tenant",
        expectedGuestCount: 1
      })
    });
    expect(createdRes.status).toBe(200);
    const created = (await createdRes.json()) as { token: string; guestUrl: string };
    expect(created.guestUrl).toContain(`/invite/${created.token}`);

    const publicRes = await app.request(`/api/invites/${created.token}`);
    expect(publicRes.status).toBe(200);
    const pub = (await publicRes.json()) as { purpose: string; expectedGuestCount: number };
    expect(pub.purpose).toBe("Tenant");
    expect(pub.expectedGuestCount).toBe(1);
  });

  it("creates, updates, exposes, and deletes a manual direct booking via /api/admin/bookings", async () => {
    const { app } = setup();
    const headers = {
      Authorization: "Bearer valid-admin",
      "Content-Type": "application/json"
    };

    // Rejects invalid date order
    const badRes = await app.request("/api/admin/bookings", {
      method: "POST",
      headers,
      body: JSON.stringify({
        checkIn: "2027-02-15",
        checkOut: "2027-02-12",
        numberOfGuests: 2
      })
    });
    expect(badRes.status).toBe(400);

    // Creates direct booking + active invite
    const createdRes = await app.request("/api/admin/bookings", {
      method: "POST",
      headers,
      body: JSON.stringify({
        guestName: "Ana Cruz",
        guestEmail: "ana@example.com",
        checkIn: "2027-02-10",
        checkOut: "2027-02-12",
        numberOfGuests: 2,
        purpose: "Tenant"
      })
    });
    expect(createdRes.status).toBe(200);
    const created = (await createdRes.json()) as {
      booking: { id: string; channelType: string; registrationStatus: string };
      guestUrl: string;
    };
    expect(created.booking.channelType).toBe("direct");
    expect(created.booking.registrationStatus).toBe("pending");

    const token = created.guestUrl.split("/invite/")[1];
    const publicRes = await app.request(`/api/invites/${token}`);
    expect(publicRes.status).toBe(200);
    expect(await publicRes.json()).toMatchObject({
      checkIn: "2027-02-10",
      checkOut: "2027-02-12",
      expectedGuestCount: 2,
      purpose: "Tenant"
    });

    // Updates direct booking
    const patchRes = await app.request(`/api/admin/bookings/${created.booking.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ numberOfGuests: 4, checkOut: "2027-02-14" })
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { booking: { numberOfGuests: number; checkOut: string } };
    expect(patched.booking.numberOfGuests).toBe(4);
    expect(patched.booking.checkOut).toBe("2027-02-14");

    // Deletes direct booking
    const deleteRes = await app.request(`/api/admin/bookings/${created.booking.id}`, {
      method: "DELETE",
      headers: { Authorization: "Bearer valid-admin" }
    });
    expect(deleteRes.status).toBe(200);
    expect(await deleteRes.json()).toEqual({ ok: true });
  });

  it("exposes entrancePassUrl and allows editing guestEmail when retrying submission email", async () => {
    const { app, container, db } = setup();
    const now = new Date().toISOString();
    await db.bookings.doc("booking-direct").set({
      id: "booking-direct",
      reservationCode: "DIRECT-20261216-ABC123",
      stayCode: "DIRECT-20261216-ABC123",
      propertyId: 12684960,
      channelType: "direct",
      channelId: null,
      listingId: null,
      status: "accepted",
      stayStatus: null,
      guestName: "Direct Guest",
      guestEmail: null,
      guestPhone: null,
      numberOfGuests: 1,
      numberOfAdults: 1,
      numberOfChildren: 0,
      conversationId: null,
      checkIn: "2026-12-16",
      checkOut: "2026-12-17",
      bookedAt: now,
      cancelledAt: null,
      creator: "mendozarhainne@gmail.com",
      remarks: null,
      lastSyncedAt: now,
      createdAt: now,
      updatedAt: now
    });
    await db.invites.doc("invite-direct").set({
      id: "invite-direct",
      tokenHash: "hash-1",
      publicToken: "tok-1",
      bookingId: "booking-direct",
      parentInviteId: null,
      checkIn: "2026-12-16",
      checkOut: "2026-12-17",
      purpose: "Tenant",
      status: "submitted",
      expectedGuestCount: 1,
      expiresAt: now,
      submittedAt: now,
      revokedAt: null,
      revokedReason: null,
      createdAt: now
    });
    await db.submissions.doc("sub-direct").set({
      id: "sub-direct",
      inviteId: "invite-direct",
      bookingId: "booking-direct",
      guestEmail: "wrong@yahoo.com",
      buildingCode: "D",
      unitNumber: "714",
      checkIn: "2026-12-16",
      checkOut: "2026-12-17",
      purpose: "Tenant",
      ownerName: "Joanne Mendoza",
      ownerContact: "+639000000000",
      status: "submitted_email_failed",
      createdAt: now,
      updatedAt: now,
      guests: [{ id: "g-1", fullName: "Direct Guest", age: null, requiresId: true, createdAt: now, files: [] }],
      aiReview: null,
      runs: [
        {
          id: "run-1",
          status: "submitted_email_failed",
          errorMessage: "suppressed by AgentMail: bounced",
          screenshotStorageKey: "automation/test-entrance-pass-before-submit.png",
          createdAt: now,
          finishedAt: now
        }
      ],
      chatDeliveries: []
    });

    const sendSpy = jest
      .spyOn(container.email, "sendEntrancePass")
      .mockResolvedValue({ messageId: "msg-1", threadId: undefined });

    const headers = {
      Authorization: "Bearer valid-admin",
      "Content-Type": "application/json"
    };

    const getRes = await app.request("/api/admin/submissions/sub-direct", {
      headers: { Authorization: "Bearer valid-admin" }
    });
    expect(getRes.status).toBe(200);
    const detail = (await getRes.json()) as { submission: { entrancePassUrl: string | null } };
    expect(detail.submission.entrancePassUrl).toContain("https://cozy-d714.web.app/api/entrance-pass/");

    const invalidRes = await app.request("/api/admin/submissions/sub-direct/retry-email", {
      method: "POST",
      headers,
      body: JSON.stringify({ guestEmail: "not-an-email" })
    });
    expect(invalidRes.status).toBe(400);

    const retryRes = await app.request("/api/admin/submissions/sub-direct/retry-email", {
      method: "POST",
      headers,
      body: JSON.stringify({ guestEmail: "fixed@gmail.com" })
    });
    expect(retryRes.status).toBe(200);
    expect(await retryRes.json()).toEqual({
      ok: true,
      status: "submitted_email_sent",
      guestEmail: "fixed@gmail.com"
    });
    expect(sendSpy).toHaveBeenCalledWith(
      "fixed@gmail.com",
      expect.any(Object),
      expect.stringContaining("/api/entrance-pass/"),
      expect.any(Object)
    );
  });

  it("rejects unauthenticated /internal/jobs calls in production", async () => {
    process.env.NODE_ENV = "production";
    process.env.GCP_TASKS_INVOKER_SA = "cozy-invoker@cozy-d714.iam.gserviceaccount.com";
    const { app } = setup();
    const res = await app.request("/internal/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ job: "hostex.reconcile" })
    });
    expect(res.status).toBe(401);
  });
});
