import type { Purpose, SubmissionStatus } from "@cozy-d-714/shared";
import type { Timestamp } from "firebase-admin/firestore";

export type InviteStatusValue = "open" | "submitted" | "revoked";

export type HostexDeliveryKindValue = "automated" | "manual";

export type HostexDeliveryStatusValue =
  | "scheduled"
  | "sending"
  | "sent"
  | "confirmed"
  | "retry_wait"
  | "blocked"
  | "unknown"
  | "cancelled"
  | "skipped_submitted";

export type HostexWebhookStatusValue = "pending" | "processing" | "processed" | "failed";

export type AiReviewStatusValue = "pending" | "checking" | "passed" | "rejected" | "review_required";

export type BookingDoc = {
  id: string;
  reservationCode: string;
  stayCode: string;
  propertyId: number;
  channelType: string;
  channelId: string | null;
  listingId: string | null;
  status: string;
  stayStatus: string | null;
  guestName: string | null;
  guestEmail: string | null;
  guestPhone: string | null;
  numberOfGuests: number | null;
  numberOfAdults: number | null;
  numberOfChildren: number | null;
  numberOfInfants?: number | null;
  numberOfPets?: number | null;
  conversationId: string | null;
  checkIn: string; // YYYY-MM-DD
  checkOut: string; // YYYY-MM-DD
  bookedAt: string | null;
  cancelledAt: string | null;
  hostexCreatedAt?: string | null;
  creator?: string | null;
  rates?: Record<string, unknown> | null;
  payment?: Record<string, unknown> | null;
  checkInDetails?: Record<string, unknown> | null;
  remarks?: string | null;
  channelRemarks?: string | null;
  tags?: string[];
  customChannel?: Record<string, unknown> | null;
  guests?: Array<Record<string, unknown>>;
  customFields?: Record<string, unknown> | null;
  inReservationBox?: boolean | null;
  additionalFees?: Array<Record<string, unknown>>;
  checkinGuideImages?: Array<Record<string, unknown>>;
  channelDetails?: Record<string, unknown> | null;
  lastSyncedAt: string;
  createdAt: string;
  updatedAt: string;
};

export type InviteDoc = {
  id: string;
  tokenHash: string;
  publicToken: string | null;
  checkIn: string; // YYYY-MM-DD
  checkOut: string; // YYYY-MM-DD
  purpose: Purpose;
  status: InviteStatusValue;
  expectedGuestCount: number;
  expiresAt: string;
  submittedAt: string | null;
  revokedAt: string | null;
  revokedReason: string | null;
  bookingId: string | null;
  parentInviteId: string | null;
  createdAt: string;
};

export type GuestFileEmbedded = {
  id: string;
  storageKey: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  deleteAfter: string;
  createdAt: string;
};

export type GuestEmbedded = {
  id: string;
  fullName: string;
  age: number | null;
  requiresId: boolean;
  createdAt: string;
  files: GuestFileEmbedded[];
};

export type SubmissionAiReviewEmbedded = {
  status: AiReviewStatusValue;
  model: string;
  results: unknown[];
  error: string | null;
  checkedAt: string | null;
  notificationSentAt: string | null;
  notificationError: string | null;
  createdAt: string;
  updatedAt: string;
};

export type AutomationRunEmbedded = {
  id: string;
  status: string;
  errorMessage: string | null;
  screenshotStorageKey: string | null;
  createdAt: string;
  finishedAt: string | null;
};

export type EntrancePassDeliveryEmbedded = {
  id: string;
  conversationId: string;
  recipient: string;
  message: string;
  status: string;
  emailSentAt: string | null;
  sentAt: string | null;
  lastAttemptAt: string | null;
  baselineMessageIds: string[];
  confirmedMessageId: string | null;
  lastError: string | null;
  createdAt: string;
};

export type SubmissionDoc = {
  id: string;
  inviteId: string;
  bookingId: string | null;
  guestEmail: string;
  buildingCode: string;
  unitNumber: string;
  checkIn: string; // YYYY-MM-DD
  checkOut: string; // YYYY-MM-DD
  purpose: string;
  ownerName: string;
  ownerContact: string;
  status: SubmissionStatus;
  createdAt: string;
  updatedAt: string;
  guests: GuestEmbedded[];
  aiReview: SubmissionAiReviewEmbedded | null;
  runs: AutomationRunEmbedded[];
  chatDeliveries: EntrancePassDeliveryEmbedded[];
};

export type HostexBookingAutomationDoc = {
  id: string;
  inviteId: string;
  bookingId: string;
  reservationCode: string;
  stayCode: string;
  propertyId: number;
  channelType: string;
  conversationId: string | null;
  dueAt: string;
  status: HostexDeliveryStatusValue;
  attempts: number;
  nextAttemptAt: string | null;
  lastAttemptAt: string | null;
  sentAt: string | null;
  confirmedAt: string | null;
  requestId: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
};

export type HostexMessageDeliveryDoc = {
  id: string;
  inviteId: string;
  bookingId: string;
  kind: HostexDeliveryKindValue;
  conversationId: string | null;
  status: HostexDeliveryStatusValue;
  attempts: number;
  nextAttemptAt: string | null;
  lastAttemptAt: string | null;
  sentAt: string | null;
  confirmedAt: string | null;
  requestId: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
};

export type HostexWebhookEventDoc = {
  id: string;
  dedupeKey: string;
  event: string;
  eventId?: string | null;
  reservationCode: string | null;
  stayCode: string | null;
  propertyId: number | null;
  listingId?: string | null;
  conversationId: string | null;
  messageId: string | null;
  eventTimestamp: string;
  payload?: Record<string, unknown> | null;
  status: HostexWebhookStatusValue;
  attempts: number;
  nextAttemptAt: string | null;
  lastError: string | null;
  createdAt: string;
  processedAt: string | null;
  expireAt?: Timestamp;
};

export type HostexWebhookCredentialDoc = {
  id: string;
  secretDigest: string;
  capturedAt: string;
};

export type AppSettingDoc = {
  key: string;
  value: unknown;
  updatedAt: string;
};

export type BackgroundJobDoc = {
  id: string;
  kind: string;
  status: "queued" | "running" | "succeeded" | "failed";
  result: unknown;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
};

export type AdminAuditEventDoc = {
  id: string;
  actorUserId: string | null;
  actorEmail: string | null;
  action: string;
  entityType: string;
  entityId: string;
  details: Record<string, unknown> | null;
  createdAt: string;
};
