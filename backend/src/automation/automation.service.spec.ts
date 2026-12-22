import { jest } from "@jest/globals";
import { createMemoryFirestoreDb } from "../db/firestore.mock.js";
import type { SubmissionDoc } from "../db/types.js";
import { AutomationService } from "./automation.service.js";

function resolved<T>(value: T) {
  return jest.fn<(...args: unknown[]) => Promise<T>>().mockResolvedValue(value);
}

function makeSubmission(overrides: Partial<SubmissionDoc> = {}): SubmissionDoc {
  const now = new Date().toISOString();
  return {
    id: "submission-1",
    inviteId: "invite-1",
    bookingId: "booking-1",
    guestEmail: "guest@example.com",
    buildingCode: "D",
    unitNumber: "714",
    checkIn: "2026-09-20",
    checkOut: "2026-09-21",
    purpose: "Tenant",
    ownerName: "Owner",
    ownerContact: "0400000000",
    status: "queued",
    createdAt: now,
    updatedAt: now,
    guests: [],
    aiReview: null,
    runs: [
      {
        id: "run-1",
        status: "queued",
        errorMessage: null,
        screenshotStorageKey: null,
        createdAt: now,
        finishedAt: null
      }
    ],
    chatDeliveries: [],
    ...overrides
  };
}

describe("AutomationService", () => {
  it("returns an expired-auth submission to the queue and starts recovery", async () => {
    const { db } = createMemoryFirestoreDb();
    await db.submissions.doc("submission-1").set(makeSubmission());

    const runner = {
      submit: resolved({
        ok: false,
        failureKind: "authentication_expired",
        error: "Google redirected to login"
      })
    };
    const recovery = {
      maintain: resolved(undefined),
      queueMayRun: resolved(true),
      recoverIfNeeded: resolved({ recovered: true })
    };
    const service = new AutomationService(
      db,
      {} as never,
      runner as never,
      {} as never,
      {} as never,
      {} as never,
      recovery as never,
      {} as never
    );

    await service.processQueue();

    const updated = (await db.submissions.doc("submission-1").get()).data()!;
    expect(updated.status).toBe("queued");
    expect(updated.runs.map((r) => r.status)).toEqual(["waiting_for_google_session", "queued"]);
    expect(recovery.recoverIfNeeded).toHaveBeenCalledWith("Google redirected to login");
  });

  it("resends an entrance pass with PNG attachment after its email was already sent", async () => {
    const { db } = createMemoryFirestoreDb();
    const now = new Date().toISOString();
    await db.submissions.doc("submission-1").set(
      makeSubmission({
        purpose: "Viewing",
        status: "submitted_email_sent",
        guests: [
          { id: "g-1", fullName: "Maria Santos", age: null, requiresId: true, createdAt: now, files: [] },
          { id: "g-2", fullName: "Jose Santos", age: null, requiresId: false, createdAt: now, files: [] }
        ],
        runs: [
          {
            id: "run-1",
            status: "submitted_email_sent",
            errorMessage: null,
            screenshotStorageKey: "automation/pass-entrance-pass-before-submit.png",
            createdAt: now,
            finishedAt: now
          }
        ]
      })
    );

    const template = { subject: "Entrance pass", html: "<p>Attached</p>" };
    const pngBytes = Buffer.from("png-bytes");
    const storage = { getBytes: resolved(pngBytes) };
    const email = { sendEntrancePass: resolved({ messageId: "message-1" }) };
    const settings = { getEmailTemplate: resolved(template) };
    const passImages = {
      createUrl: jest.fn(() => "https://cozy-d714.web.app/api/entrance-pass/signed-token")
    };
    const chat = {
      prepare: resolved({ id: "delivery-1", submissionId: "submission-1" }),
      emailSent: resolved(undefined),
      emailFailed: resolved(undefined)
    };

    const service = new AutomationService(
      db,
      storage as never,
      {} as never,
      settings as never,
      email as never,
      passImages as never,
      { maintain: resolved(undefined), queueMayRun: resolved(true) } as never,
      chat as never
    );

    await expect(service.retryEmail("submission-1")).resolves.toEqual({
      ok: true,
      status: "submitted_email_sent",
      guestEmail: "guest@example.com"
    });
    expect(email.sendEntrancePass).toHaveBeenCalledWith(
      "guest@example.com",
      template,
      "https://cozy-d714.web.app/api/entrance-pass/signed-token",
      expect.objectContaining({
        purpose: "Viewing",
        attachment: {
          filename: "matina-enclaves-entrance-pass.png",
          contentType: "image/png",
          bytes: pngBytes
        }
      })
    );
    expect(chat.emailSent).toHaveBeenCalledWith("submission-1", "delivery-1");
    const updated = (await db.submissions.doc("submission-1").get()).data()!;
    expect(updated.status).toBe("submitted_email_sent");
  });

  it("emails the entrance pass without platform chat when booking is direct", async () => {
    const { db } = createMemoryFirestoreDb();
    const now = new Date().toISOString();
    await db.submissions.doc("submission-1").set(
      makeSubmission({
        status: "submitted_email_failed",
        runs: [
          {
            id: "run-1",
            status: "submitted_email_failed",
            errorMessage: "temporary error",
            screenshotStorageKey: "automation/pass-entrance-pass-before-submit.png",
            createdAt: now,
            finishedAt: now
          }
        ]
      })
    );

    const template = { subject: "Entrance pass", html: "<p>Attached</p>" };
    const storage = { getBytes: resolved(Buffer.from("png-bytes")) };
    const email = { sendEntrancePass: resolved({ messageId: "message-2" }) };
    const settings = { getEmailTemplate: resolved(template) };
    const passImages = {
      createUrl: jest.fn(() => "https://cozy-d714.web.app/api/entrance-pass/signed-token")
    };
    const chat = {
      prepare: resolved({ id: null, submissionId: "submission-1" }),
      emailSent: resolved(undefined),
      emailFailed: resolved(undefined)
    };

    const service = new AutomationService(
      db,
      storage as never,
      {} as never,
      settings as never,
      email as never,
      passImages as never,
      { maintain: resolved(undefined), queueMayRun: resolved(true) } as never,
      chat as never
    );

    await expect(service.retryEmail("submission-1")).resolves.toEqual({
      ok: true,
      status: "submitted_email_sent",
      guestEmail: "guest@example.com"
    });
    expect(email.sendEntrancePass).toHaveBeenCalledTimes(1);
    expect(chat.emailSent).not.toHaveBeenCalled();
    expect(chat.emailFailed).not.toHaveBeenCalled();
  });

  it("updates guestEmail, records audit log, and resends the entrance pass to the corrected address", async () => {
    const { db } = createMemoryFirestoreDb();
    const now = new Date().toISOString();
    await db.submissions.doc("submission-1").set(
      makeSubmission({
        guestEmail: "typo_guest@yahoo.com",
        status: "submitted_email_failed",
        runs: [
          {
            id: "run-1",
            status: "submitted_email_failed",
            errorMessage: "AgentMail API failed (403): suppressed by AgentMail: bounced",
            screenshotStorageKey: "automation/pass-entrance-pass-before-submit.png",
            createdAt: now,
            finishedAt: now
          }
        ]
      })
    );

    const template = { subject: "Entrance pass", html: "<p>Attached</p>" };
    const storage = { getBytes: resolved(Buffer.from("png-bytes")) };
    const email = { sendEntrancePass: resolved({ messageId: "message-3" }) };
    const settings = { getEmailTemplate: resolved(template) };
    const passImages = {
      createUrl: jest.fn(() => "https://cozy-d714.web.app/api/entrance-pass/signed-token")
    };
    const chat = {
      prepare: jest.fn(async () => {
        const current = (await db.submissions.doc("submission-1").get()).data()!;
        expect(current.guestEmail).toBe("real.guest@gmail.com");
        return { id: null, submissionId: "submission-1" };
      }),
      emailSent: resolved(undefined),
      emailFailed: resolved(undefined)
    };
    const audit = { record: resolved(undefined) };

    const service = new AutomationService(
      db,
      storage as never,
      {} as never,
      settings as never,
      email as never,
      passImages as never,
      { maintain: resolved(undefined), queueMayRun: resolved(true) } as never,
      chat as never,
      audit as never
    );

    await expect(
      service.retryEmail(
        "submission-1",
        { guestEmail: "  real.guest@gmail.com  " },
        { id: "admin-1", email: "mendozarhainne@gmail.com" }
      )
    ).resolves.toEqual({
      ok: true,
      status: "submitted_email_sent",
      guestEmail: "real.guest@gmail.com"
    });

    expect(email.sendEntrancePass).toHaveBeenCalledWith(
      "real.guest@gmail.com",
      template,
      "https://cozy-d714.web.app/api/entrance-pass/signed-token",
      expect.any(Object)
    );
    expect(audit.record).toHaveBeenCalledWith(
      { id: "admin-1", email: "mendozarhainne@gmail.com" },
      "submission.email_updated",
      "submission",
      "submission-1",
      { previousEmail: "typo_guest@yahoo.com", guestEmail: "real.guest@gmail.com" }
    );
    const updated = (await db.submissions.doc("submission-1").get()).data()!;
    expect(updated.guestEmail).toBe("real.guest@gmail.com");
    expect(updated.status).toBe("submitted_email_sent");
    expect(updated.runs[0].errorMessage).toBeNull();
  });
});
