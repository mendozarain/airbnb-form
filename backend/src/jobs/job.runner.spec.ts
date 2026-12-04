import { jest } from "@jest/globals";
import { createMemoryFirestoreDb } from "../db/firestore.mock.js";
import { JobRunner } from "./job.runner.js";

const fn = () => jest.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue(undefined);

async function fixture(overrides: { queued?: number; pending?: number; mayRun?: boolean } = {}) {
  const { db } = createMemoryFirestoreDb();
  for (let i = 0; i < (overrides.queued ?? 0); i += 1) {
    await db.submissions.doc(`q-${i}`).set({ id: `q-${i}`, status: "queued" } as never);
  }
  for (let i = 0; i < (overrides.pending ?? 0); i += 1) {
    await db.submissions.doc(`p-${i}`).set({ id: `p-${i}`, status: "ai_check_pending" } as never);
  }

  const automation = { processQueue: fn(), cleanup: fn() };
  const aiReview = { processQueue: fn() };
  const chat = { processQueue: fn() };
  const hostex = {
    processWebhookEvents: fn(),
    processDeliveryQueue: fn(),
    scheduledReservationSync: fn(),
    syncNow: fn()
  };
  const googleRecovery = { queueMayRun: fn().mockResolvedValue(overrides.mayRun ?? true), markResolved: fn(), retry: fn() };
  const google = { check: fn() };
  const dispatcher = { enqueue: fn(), registerLocalHandler: jest.fn() };
  const background = {
    track: jest.fn<(id: string, work: () => Promise<unknown>) => Promise<void>>(async (_id, work) => {
      await work();
    })
  };

  const runner = new JobRunner({
    db,
    dispatcher: dispatcher as never,
    background: background as never,
    automation: automation as never,
    aiReview: aiReview as never,
    chat: chat as never,
    hostex: hostex as never,
    google: google as never,
    googleRecovery: googleRecovery as never
  });
  return { runner, automation, aiReview, chat, hostex, google, googleRecovery, dispatcher, background };
}

describe("JobRunner", () => {
  it("routes wake-up jobs to the service methods", async () => {
    const { runner, hostex, automation } = await fixture();
    await runner.run({ job: "hostex.webhooks" });
    await runner.run({ job: "hostex.deliveries" });
    await runner.run({ job: "automation.cleanup" });

    expect(hostex.processWebhookEvents).toHaveBeenCalledTimes(1);
    expect(hostex.processDeliveryQueue).toHaveBeenCalledTimes(1);
    expect(automation.cleanup).toHaveBeenCalledTimes(1);
  });

  it("re-enqueues the automation drain while submissions are still queued and Google is usable", async () => {
    const { runner, dispatcher, automation } = await fixture({ queued: 2 });
    await runner.run({ job: "automation.queue", hop: 3 });

    expect(automation.processQueue).toHaveBeenCalledTimes(1);
    expect(dispatcher.enqueue).toHaveBeenCalledWith("automation.queue", { hop: 4, delaySeconds: 2 });
  });

  it("does not chain while Google recovery is blocking the queue, or past the hop limit", async () => {
    const blocked = await fixture({ queued: 2, mayRun: false });
    await blocked.runner.run({ job: "automation.queue" });
    expect(blocked.dispatcher.enqueue).not.toHaveBeenCalled();

    const exhausted = await fixture({ queued: 2 });
    await exhausted.runner.run({ job: "automation.queue", hop: 25 });
    expect(exhausted.dispatcher.enqueue).not.toHaveBeenCalled();
  });

  it("chains the AI review drain while checks are pending", async () => {
    const { runner, dispatcher } = await fixture({ pending: 1 });
    await runner.run({ job: "aiReview.queue" });
    expect(dispatcher.enqueue).toHaveBeenCalledWith("aiReview.queue", { hop: 1, delaySeconds: 2 });
  });

  it("reconcile covers a missed webhook and wakes the submission queues", async () => {
    const { runner, dispatcher, hostex } = await fixture();
    await runner.run({ job: "hostex.reconcile" });

    expect(hostex.scheduledReservationSync).toHaveBeenCalled();
    expect(hostex.processWebhookEvents).toHaveBeenCalled();
    expect(hostex.processDeliveryQueue).toHaveBeenCalled();
    expect(dispatcher.enqueue).toHaveBeenCalledWith("aiReview.queue");
    expect(dispatcher.enqueue).toHaveBeenCalledWith("automation.queue");
  });

  it("tracks admin jobs and marks Google session resolved after a valid check", async () => {
    const { runner, background, google, googleRecovery, hostex } = await fixture();
    google.check.mockResolvedValue({ valid: true });
    await runner.run({ job: "admin.googleCheck", backgroundJobId: "job-1" });
    await runner.run({ job: "admin.hostexSync", backgroundJobId: "job-2" });

    expect(background.track).toHaveBeenCalledTimes(2);
    expect(googleRecovery.markResolved).toHaveBeenCalledTimes(1);
    expect(hostex.syncNow).toHaveBeenCalledTimes(1);
  });
});
