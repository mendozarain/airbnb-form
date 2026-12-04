import { jest } from "@jest/globals";
import { AuditService } from "../audit/audit.service.js";
import { createMemoryFirestoreDb } from "../db/firestore.mock.js";
import { InvitesService } from "./invites.service.js";

describe("InvitesService", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env.PUBLIC_APP_URL = "https://cozy-d714.web.app";
    process.env.OWNER_NAME = "Joanne Mendoza";
    process.env.OWNER_CONTACT = "+639000000000";
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("creates an invite, accepts a valid submission, marks invite submitted, and queues AI check", async () => {
    const { db } = createMemoryFirestoreDb();
    const storage = {
      head: jest.fn<() => Promise<unknown>>().mockResolvedValue({
        size: 512,
        contentType: "image/jpeg",
        metadata: { originalName: "id.jpg" }
      })
    };
    const settings = {
      isAutoQueueEnabled: jest.fn<() => Promise<boolean>>().mockResolvedValue(true),
      isAiIdCheckEnabled: jest.fn<() => Promise<boolean>>().mockResolvedValue(true)
    };
    const jobs = { enqueue: jest.fn<() => Promise<void>>().mockResolvedValue(undefined) };

    const service = new InvitesService(db, storage as never, new AuditService(db), settings as never, jobs as never);

    const created = await service.create({
      checkIn: "2026-12-20",
      checkOut: "2026-12-22",
      purpose: "Tenant",
      expectedGuestCount: 2
    });
    const invites = (await db.invites.get()).docs.map((d) => d.data());
    const inviteId = invites[0].id;

    const submitted = await service.submit(created.token, {
      guestEmail: "guest@example.com",
      guests: [
        { fullName: "Primary Guest", idFileKey: `ids/${inviteId}/id.jpg` },
        { fullName: "Second Guest" }
      ],
      acceptedRules: true
    });

    expect(submitted.status).toBe("ai_check_pending");
    expect(jobs.enqueue).toHaveBeenCalledWith("aiReview.queue");

    const updatedInvite = (await db.invites.doc(inviteId).get()).data()!;
    expect(updatedInvite.status).toBe("submitted");

    // Second submission on same token must fail with 410 Gone
    await expect(
      service.submit(created.token, {
        guestEmail: "guest@example.com",
        guests: [
          { fullName: "Primary Guest", idFileKey: `ids/${inviteId}/id.jpg` },
          { fullName: "Second Guest" }
        ],
        acceptedRules: true
      })
    ).rejects.toThrow("Invite is expired or already used");
  });
});
