import { randomUUID } from "node:crypto";
import type { FirestoreDb } from "../db/firestore.js";

export type AuditActor = { id?: string | null; email?: string | null };

export class AuditService {
  constructor(private readonly db: FirestoreDb) {}

  async record(
    actor: AuditActor | undefined,
    action: string,
    entityType: string,
    entityId: string,
    details?: Record<string, unknown>
  ) {
    const id = randomUUID();
    const doc = {
      id,
      actorUserId: actor?.id ?? null,
      actorEmail: actor?.email ?? null,
      action,
      entityType,
      entityId,
      details: details ?? null,
      createdAt: new Date().toISOString()
    };
    await this.db.adminAuditEvents.doc(id).set(doc);
    return doc;
  }
}
