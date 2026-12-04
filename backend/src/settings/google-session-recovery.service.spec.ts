import { describe, expect, it, jest } from "@jest/globals";
import { createMemoryFirestoreDb } from "../db/firestore.mock.js";
import { GoogleSessionRecoveryService } from "./google-session-recovery.service.js";

describe("GoogleSessionRecoveryService", () => {
  it("does not call Browser Use when the existing session verifies", async () => {
    const { db } = createMemoryFirestoreDb();
    const snapshot = {
      state: { cookies: [], origins: [] },
      pointer: {
        key: "google/sessions/current.json",
        version: "current",
        savedAt: "2026-09-10T00:00:00.000Z",
        source: "manual" as const
      },
      pointerUpdatedAt: "2026-09-10T00:00:00.000Z"
    };
    const browserUse = {
      configured: jest.fn(() => true),
      recoverGoogleSession: jest.fn()
    };
    const google = {
      loadStorageStateWithVersion: jest.fn<() => Promise<typeof snapshot>>().mockResolvedValue(snapshot),
      verifyStorageState: jest
        .fn<
          () => Promise<{
            health: { valid: boolean; checkedAt: string; message: string };
            refreshed: typeof snapshot.state;
          }>
        >()
        .mockResolvedValue({
          health: { valid: true, checkedAt: "2026-09-10T00:01:00.000Z", message: "Valid" },
          refreshed: snapshot.state
        }),
      refreshActiveState: jest
        .fn<(state: unknown, current: unknown) => Promise<boolean>>()
        .mockResolvedValue(true)
    };
    const service = new GoogleSessionRecoveryService(
      db,
      browserUse as never,
      google as never,
      {} as never
    );

    await expect(service.recoverIfNeeded("Google redirected to login")).resolves.toMatchObject({
      recovered: true
    });
    expect(browserUse.recoverGoogleSession).not.toHaveBeenCalled();
    expect(google.refreshActiveState).toHaveBeenCalledWith(snapshot.state, snapshot);
  });

  it("keeps a live recovery lease closed and allows an expired lease to resume", async () => {
    const { db } = createMemoryFirestoreDb();
    await db.settings.doc("google_recovery_state").set({
      key: "google_recovery_state",
      value: {
        state: "recovering",
        leaseUntil: new Date(Date.now() + 60_000).toISOString(),
        alertDelivery: { attempts: 0 }
      },
      updatedAt: new Date().toISOString()
    });
    const service = new GoogleSessionRecoveryService(
      db,
      { configured: () => true } as never,
      {} as never,
      {} as never
    );

    await expect(service.queueMayRun()).resolves.toBe(false);
    await db.settings.doc("google_recovery_state").set({
      key: "google_recovery_state",
      value: {
        state: "recovering",
        leaseUntil: new Date(Date.now() - 60_000).toISOString(),
        alertDelivery: { attempts: 0 }
      },
      updatedAt: new Date().toISOString()
    });
    await expect(service.queueMayRun()).resolves.toBe(true);
  });
});
