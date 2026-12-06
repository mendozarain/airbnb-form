import { randomUUID } from "node:crypto";
import { notFound } from "../common/errors.js";
import type { FirestoreDb } from "../db/firestore.js";
import type { BackgroundJobDoc } from "../db/types.js";
import type { AdminJob } from "./job-names.js";
import type { JobDispatcher } from "./job.dispatcher.js";

const ACTIVE_WINDOW_MS = 20 * 60_000;

export type BackgroundJobView = {
  id: string;
  kind: string;
  status: "queued" | "running" | "succeeded" | "failed";
  result: unknown;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
};

export class BackgroundJobsService {
  constructor(
    private readonly db: FirestoreDb,
    private readonly dispatcher: JobDispatcher
  ) {}

  async start(kind: AdminJob, data?: Record<string, unknown>) {
    const cutoff = new Date(Date.now() - ACTIVE_WINDOW_MS).toISOString();
    const snap = await this.db.backgroundJobs.where("kind", "==", kind).get();
    const active = snap.docs
      .map((doc) => doc.data())
      .filter((job) => (job.status === "queued" || job.status === "running") && job.createdAt > cutoff)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];

    if (active) return { jobId: active.id, status: active.status, alreadyRunning: true };

    const id = randomUUID();
    const job: BackgroundJobDoc = {
      id,
      kind,
      status: "queued",
      result: null,
      error: null,
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null
    };
    await this.db.backgroundJobs.doc(id).set(job);
    await this.dispatcher.enqueue(kind, { backgroundJobId: id, data });
    return { jobId: id, status: job.status };
  }

  async get(id: string): Promise<BackgroundJobView> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound("Job not found");
    const snap = await this.db.backgroundJobs.doc(id).get();
    const job = snap.data();
    if (!job) throw notFound("Job not found");
    return {
      id: job.id,
      kind: job.kind,
      status: job.status,
      result: job.result,
      error: job.error,
      createdAt: job.createdAt,
      finishedAt: job.finishedAt
    };
  }

  async track(id: string, work: () => Promise<unknown>) {
    const ref = this.db.backgroundJobs.doc(id);
    const claimed = await this.db.firestore.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const job = snap.data();
      if (!job || job.status !== "queued") return false;
      tx.update(ref, { status: "running", startedAt: new Date().toISOString() });
      return true;
    });
    if (!claimed) return;

    try {
      const result = await work();
      await ref.update({
        status: "succeeded",
        result: result === undefined ? null : JSON.parse(JSON.stringify(result)),
        finishedAt: new Date().toISOString()
      });
    } catch (error) {
      await ref.update({
        status: "failed",
        error: (error instanceof Error ? error.message : String(error)).slice(0, 1000),
        finishedAt: new Date().toISOString()
      });
    }
  }
}
