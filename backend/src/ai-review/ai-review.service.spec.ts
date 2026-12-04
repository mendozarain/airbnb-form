import { jest } from "@jest/globals";
import { guestRequiresId, requiresGuestId } from "@cozy-d-714/shared";
import { createMemoryFirestoreDb } from "../db/firestore.mock.js";
import type { SubmissionDoc } from "../db/types.js";
import { AI_REVIEW_MODEL } from "../settings/settings.service.js";
import {
  AiReviewService,
  classifyModelResult,
  readStoredResults,
  type ModelDocument,
  type ModelResult
} from "./ai-review.service.js";

describe("AI ID review", () => {
  const juanId: ModelDocument = {
    appearsPhotoId: true,
    nameAsPrinted: "JUAN M DELA CRUZ",
    belongsToGuest: false
  };
  function modelResult(overrides: Partial<ModelResult> & Pick<ModelResult, "verdict">): ModelResult {
    return {
      imageReadable: true,
      confidence: 0.96,
      reason: "Checked against the entered name",
      documents: [{ ...juanId, belongsToGuest: overrides.verdict === "match" }],
      ...overrides
    };
  }

  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.GEMINI_API_KEY;
    delete process.env.GCP_VERTEX_PROJECT;
  });

  it("requires an ID only for the form-filler (guest index 0)", () => {
    expect(guestRequiresId(0)).toBe(true);
    expect(guestRequiresId(1)).toBe(false);
    expect(guestRequiresId(2)).toBe(false);
  });

  it("keeps the legacy age-based ID helper for historical data", () => {
    expect(requiresGuestId(15)).toBe(false);
    expect(requiresGuestId(16)).toBe(true);
    expect(requiresGuestId(59)).toBe(true);
    expect(requiresGuestId(60)).toBe(false);
  });

  it("accepts a partial typed name when the model says the ID matches", () => {
    const result = classifyModelResult(
      "guest-1",
      "Juan Cruz",
      modelResult({
        verdict: "match",
        reason: "Middle name omitted; given name and surname agree",
        documents: [{ ...juanId, nameAsPrinted: "JUAN DELA CRUZ", belongsToGuest: true }]
      })
    );
    expect(result.verdict).toBe("match");
    expect(result.matchedName).toBe("JUAN DELA CRUZ");
    expect(result.extractedNames).toEqual(["JUAN DELA CRUZ"]);
  });

  it("rejects a different person when the model reports a high-confidence mismatch", () => {
    const result = classifyModelResult(
      "guest-1",
      "Pedro Reyes",
      modelResult({
        verdict: "mismatch",
        confidence: 0.97,
        reason: "The ID clearly names a different person",
        documents: [{ ...juanId, belongsToGuest: false }]
      })
    );
    expect(result.verdict).toBe("clear_mismatch");
    expect(result.matchedName).toBeNull();
    expect(result.extractedNames).toEqual(["JUAN M DELA CRUZ"]);
  });

  it("does not auto-reject a partial or reordered compound name when the model says mismatch", () => {
    const printed = "MARIA CLARA SANTOS DELA CRUZ";
    const mismatch = (enteredName: string, nameAsPrinted = printed) =>
      classifyModelResult(
        "guest-1",
        enteredName,
        modelResult({
          verdict: "mismatch",
          confidence: 1,
          reason: "The model treated the names as different people",
          documents: [{ appearsPhotoId: true, nameAsPrinted, belongsToGuest: false }]
        })
      );

    expect(mismatch("Maria Dela Cruz").verdict).toBe("uncertain");
    expect(mismatch("Maria Santos Dela Cruz").verdict).toBe("uncertain");
    expect(mismatch("Maria De La Cruz", "MARIA DELA CRUZ").verdict).toBe("uncertain");
    expect(mismatch("Pedro Santoz", "PEDRO SANTOS").verdict).toBe("uncertain");
    expect(mismatch("John Smith").verdict).toBe("clear_mismatch");
  });

  it("holds an unsure or low-confidence result for manual review", () => {
    expect(
      classifyModelResult(
        "guest-1",
        "Pedro Reyes",
        modelResult({ verdict: "mismatch", confidence: 0.62, reason: "Name is partly unclear" })
      ).verdict
    ).toBe("uncertain");
    expect(
      classifyModelResult(
        "guest-1",
        "Juan Dela Cruz",
        modelResult({ verdict: "unsure", confidence: 0.4, reason: "Could not tell" })
      ).verdict
    ).toBe("uncertain");
    expect(
      classifyModelResult(
        "guest-1",
        "Juan Dela Cruz",
        modelResult({ verdict: "match", imageReadable: false })
      ).verdict
    ).toBe("uncertain");
  });

  it("normalizes legacy stored results", () => {
    const normalized = readStoredResults([
      { guestId: "g-1", enteredName: "Juan", extractedName: "JUAN", verdict: "match", confidence: 0.99, reason: "ok" }
    ]);
    expect(normalized[0]).toMatchObject({
      guestId: "g-1",
      extractedNames: ["JUAN"],
      matchedName: "JUAN"
    });
  });

  it("processes a queued AI check in Firestore and queues automation when matched", async () => {
    process.env.GEMINI_API_KEY = "test-gemini-key";
    const { db } = createMemoryFirestoreDb();
    const now = new Date().toISOString();
    const submission: SubmissionDoc = {
      id: "sub-1",
      inviteId: "inv-1",
      bookingId: "book-1",
      guestEmail: "juan@example.com",
      buildingCode: "D",
      unitNumber: "714",
      checkIn: "2026-12-10",
      checkOut: "2026-12-12",
      purpose: "Tenant",
      ownerName: "Owner",
      ownerContact: "0900",
      status: "ai_check_pending",
      createdAt: now,
      updatedAt: now,
      guests: [
        {
          id: "g-1",
          fullName: "Juan Dela Cruz",
          age: null,
          requiresId: true,
          createdAt: now,
          files: [
            {
              id: "f-1",
              storageKey: "ids/inv-1/id.jpg",
              filename: "id.jpg",
              contentType: "image/jpeg",
              sizeBytes: 100,
              deleteAfter: now,
              createdAt: now
            }
          ]
        }
      ],
      aiReview: {
        status: "pending",
        model: AI_REVIEW_MODEL,
        results: [],
        error: null,
        checkedAt: null,
        notificationSentAt: null,
        notificationError: null,
        createdAt: now,
        updatedAt: now
      },
      runs: [],
      chatDeliveries: []
    };
    await db.submissions.doc("sub-1").set(submission);

    jest.spyOn(global, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      image_readable: true,
                      verdict: "match",
                      confidence: 0.98,
                      reason: "Name matches ID",
                      documents: [
                        {
                          appears_photo_id: true,
                          name_as_printed: "JUAN DELA CRUZ",
                          belongs_to_guest: true
                        }
                      ]
                    })
                  }
                ]
              }
            }
          ]
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    const storage = { getBytes: jest.fn<() => Promise<Buffer>>().mockResolvedValue(Buffer.from("jpg")) };
    const settings = {
      isAiIdCheckEnabled: jest.fn<() => Promise<boolean>>().mockResolvedValue(true),
      isAutoQueueEnabled: jest.fn<() => Promise<boolean>>().mockResolvedValue(true),
      getAiReviewEmail: jest.fn<() => Promise<string>>().mockResolvedValue("admin@example.com")
    };
    const email = { sendMessage: jest.fn<() => Promise<object>>().mockResolvedValue({}) };
    const audit = { record: jest.fn<() => Promise<object>>().mockResolvedValue({}) };
    const jobs = { enqueue: jest.fn<() => Promise<void>>().mockResolvedValue(undefined) };

    const service = new AiReviewService(
      db,
      storage as never,
      settings as never,
      email as never,
      audit as never,
      jobs as never
    );

    await service.processQueue();

    const updated = (await db.submissions.doc("sub-1").get()).data()!;
    expect(updated.status).toBe("queued");
    expect(updated.aiReview?.status).toBe("passed");
    expect(updated.runs).toHaveLength(1);
    expect(jobs.enqueue).toHaveBeenCalledWith("automation.queue");
  });
});
