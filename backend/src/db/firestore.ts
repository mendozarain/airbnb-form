import { getFirestore, type CollectionReference, type Firestore } from "firebase-admin/firestore";
import { ensureFirebaseApp } from "../auth/firebase-auth.js";
import type {
  AdminAuditEventDoc,
  AppSettingDoc,
  BackgroundJobDoc,
  BookingDoc,
  HostexBookingAutomationDoc,
  HostexMessageDeliveryDoc,
  HostexWebhookCredentialDoc,
  HostexWebhookEventDoc,
  InviteDoc,
  SubmissionDoc
} from "./types.js";

export class FirestoreDb {
  readonly firestore: Firestore;

  constructor(firestore?: Firestore) {
    if (firestore) {
      this.firestore = firestore;
    } else {
      ensureFirebaseApp();
      this.firestore = getFirestore();
    }
  }

  get bookings() {
    return this.firestore.collection("bookings") as CollectionReference<BookingDoc>;
  }
  get invites() {
    return this.firestore.collection("invites") as CollectionReference<InviteDoc>;
  }
  get submissions() {
    return this.firestore.collection("submissions") as CollectionReference<SubmissionDoc>;
  }
  get settings() {
    return this.firestore.collection("settings") as CollectionReference<AppSettingDoc>;
  }
  get hostexBookingAutomations() {
    return this.firestore.collection("hostexBookingAutomations") as CollectionReference<HostexBookingAutomationDoc>;
  }
  get hostexMessageDeliveries() {
    return this.firestore.collection("hostexMessageDeliveries") as CollectionReference<HostexMessageDeliveryDoc>;
  }
  get webhookEvents() {
    return this.firestore.collection("webhookEvents") as CollectionReference<HostexWebhookEventDoc>;
  }
  get hostexWebhookCredentials() {
    return this.firestore.collection("hostexWebhookCredentials") as CollectionReference<HostexWebhookCredentialDoc>;
  }
  get backgroundJobs() {
    return this.firestore.collection("backgroundJobs") as CollectionReference<BackgroundJobDoc>;
  }
  get adminAuditEvents() {
    return this.firestore.collection("adminAuditEvents") as CollectionReference<AdminAuditEventDoc>;
  }
}

export function isAlreadyExistsError(error: unknown) {
  const code = (error as { code?: number | string } | null)?.code;
  return code === 6 || code === "ALREADY_EXISTS" || code === "already-exists";
}
