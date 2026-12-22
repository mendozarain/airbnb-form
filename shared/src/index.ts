import { z } from "zod";

export const PURPOSES = ["Tenant", "Visitor of Tenant", "Viewing"] as const;
export const BUILDING_CODES = ["A", "B", "C", "D"] as const;
export const INVITE_STATUSES = ["open", "submitted"] as const;
export const BOOKING_STATUSES = [
  "accepted",
  "cancelled",
  "wait_accept",
  "wait_pay",
  "denied",
  "timeout"
] as const;
export const SUBMISSION_STATUSES = [
  "ai_check_pending",
  "ai_checking",
  "ai_review_required",
  "ready_for_review",
  "queued",
  "submitting",
  "failed",
  "submitted_email_failed",
  "rejected",
  "submitted",
  "submitted_email_sent"
] as const;

export const MINOR_ID_CUTOFF = 16;
export const SENIOR_ID_CUTOFF = 60;
export const MAX_GUESTS = 10;

/** True for manually created direct bookings (not synced from Hostex/OTAs). */
export function isDirectBooking(channelType: string | null | undefined) {
  return channelType?.trim().toLowerCase() === "direct";
}

/** OTA relay addresses (Booking.com, Agoda, Airbnb) that don't reach the guest's own inbox. */
export function isRelayEmail(email: string | null | undefined) {
  if (!email?.trim()) return true;
  return /@(guest\.booking\.com|[\w.-]*agoda[\w.-]*|guest\.airbnb\.com|[\w.-]*expediapartnercentral\.com)$/i.test(
    email.trim()
  );
}

/** The form-filler (guest index 0) must upload one ID; other guests are names only. */
export function guestRequiresId(index: number) {
  return index === 0;
}

/** @deprecated Prefer guestRequiresId — ages are no longer collected. */
export function requiresGuestId(age: number, lowerCutoff = MINOR_ID_CUTOFF, upperCutoff = SENIOR_ID_CUTOFF) {
  return age >= lowerCutoff && age < upperCutoff;
}

export function clampExpectedGuestCount(value: number | null | undefined, fallback = 1) {
  if (value == null || !Number.isFinite(value)) return fallback;
  return Math.min(MAX_GUESTS, Math.max(1, Math.trunc(value)));
}

export const expectedGuestCountSchema = z.coerce.number().int().min(1).max(MAX_GUESTS);

export const guestSchema = z.object({
  fullName: z.string().trim().min(1, "Guest name is required"),
  idFileKey: z.string().optional()
});

export const createInviteSchema = z
  .object({
    checkIn: z.string().date(),
    checkOut: z.string().date(),
    purpose: z.enum(PURPOSES, { message: "Purpose is required" }),
    expiresAt: z.string().datetime().optional(),
    expectedGuestCount: expectedGuestCountSchema.optional()
  })
  .refine((value) => value.checkOut >= value.checkIn, {
    message: "Check-out must be on or after check-in",
    path: ["checkOut"]
  });

export const createBookingInviteSchema = z.object({
  purpose: z.enum(PURPOSES, { message: "Purpose is required" }),
  expiresAt: z.string().datetime().optional(),
  expectedGuestCount: expectedGuestCountSchema.optional()
});

export const updateInviteSchema = z.object({
  purpose: z.enum(PURPOSES).optional(),
  expiresAt: z.string().datetime().optional(),
  expectedGuestCount: expectedGuestCountSchema.optional()
});

export const regenerateInviteSchema = z.object({
  expiresAt: z.string().datetime().optional()
});

export const emailInviteSchema = z.object({ email: z.string().trim().email("Enter a valid email") });

export const assignInviteBookingSchema = z.object({ bookingId: z.string().min(1).nullable() });

const optionalTrimmedString = (max: number) =>
  z.preprocess(
    (value) => (typeof value === "string" ? value.trim() || undefined : value),
    z.string().max(max).optional()
  );

const nullableTrimmedString = (max: number) =>
  z.preprocess(
    (value) => (typeof value === "string" ? value.trim() || null : value),
    z.string().max(max).nullable().optional()
  );

export const createManualBookingSchema = z
  .object({
    guestName: optionalTrimmedString(120),
    guestEmail: z.preprocess(
      (value) => (typeof value === "string" ? value.trim() || undefined : value),
      z.string().email("Enter a valid email").optional()
    ),
    guestPhone: optionalTrimmedString(40),
    checkIn: z.string().date(),
    checkOut: z.string().date(),
    numberOfGuests: expectedGuestCountSchema.default(1),
    purpose: z.enum(PURPOSES, { message: "Purpose is required" }).default("Tenant"),
    remarks: optionalTrimmedString(500),
    expiresAt: z.string().datetime().optional()
  })
  .refine((value) => value.checkOut >= value.checkIn, {
    message: "Check-out must be on or after check-in",
    path: ["checkOut"]
  });

export const updateManualBookingSchema = z
  .object({
    guestName: optionalTrimmedString(120),
    guestEmail: z.preprocess(
      (value) => (typeof value === "string" ? value.trim() || null : value),
      z.string().email("Enter a valid email").nullable().optional()
    ),
    guestPhone: nullableTrimmedString(40),
    checkIn: z.string().date().optional(),
    checkOut: z.string().date().optional(),
    numberOfGuests: expectedGuestCountSchema.optional(),
    remarks: nullableTrimmedString(500)
  })
  .refine((value) => !value.checkIn || !value.checkOut || value.checkOut >= value.checkIn, {
    message: "Check-out must be on or after check-in",
    path: ["checkOut"]
  });

export const guestSubmissionSchema = z
  .object({
    guestEmail: z.string().email("Guest email is required"),
    guests: z.array(guestSchema).min(1).max(MAX_GUESTS),
    acceptedRules: z.literal(true)
  })
  .superRefine((value, ctx) => {
    if (!value.guests[0]?.idFileKey) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Upload a photo of your ID",
        path: ["guests", 0, "idFileKey"]
      });
    }
  });

export const editableGuestSchema = z.object({
  id: z.string().min(1).optional(),
  fullName: z.string().trim().min(1, "Guest name is required"),
  retainFileIds: z.array(z.string().min(1)).default([]),
  idFileKey: z.string().optional()
});

export const updateSubmissionSchema = z.object({
  guestEmail: z.string().email("Guest email is required"),
  purpose: z.enum(PURPOSES),
  guests: z.array(editableGuestSchema).min(1).max(MAX_GUESTS)
});

export const retrySubmissionEmailSchema = z.object({
  guestEmail: z.string().trim().email("Enter a valid email").optional()
});

export const publicInviteSchema = z.object({
  token: z.string(),
  checkIn: z.string(),
  checkOut: z.string(),
  buildingCode: z.enum(BUILDING_CODES),
  unitNumber: z.string(),
  purpose: z.enum(PURPOSES),
  ownerName: z.string(),
  ownerContact: z.string(),
  expectedGuestCount: expectedGuestCountSchema
});

export type Purpose = (typeof PURPOSES)[number];
export type BuildingCode = (typeof BUILDING_CODES)[number];
export type InviteStatus = (typeof INVITE_STATUSES)[number];
export type SubmissionStatus = (typeof SUBMISSION_STATUSES)[number];
export type GuestSubmission = z.infer<typeof guestSubmissionSchema>;
export type UpdateSubmissionInput = z.infer<typeof updateSubmissionSchema>;
export type RetrySubmissionEmailInput = z.infer<typeof retrySubmissionEmailSchema>;
export type CreateInviteInput = z.infer<typeof createInviteSchema>;
export type CreateBookingInviteInput = z.infer<typeof createBookingInviteSchema>;
export type UpdateInviteInput = z.infer<typeof updateInviteSchema>;
export type RegenerateInviteInput = z.infer<typeof regenerateInviteSchema>;
export type PublicInvite = z.infer<typeof publicInviteSchema>;
export type EmailInviteInput = z.infer<typeof emailInviteSchema>;
export type CreateManualBookingInput = z.input<typeof createManualBookingSchema>;
export type ParsedCreateManualBookingInput = z.infer<typeof createManualBookingSchema>;
export type UpdateManualBookingInput = z.input<typeof updateManualBookingSchema>;
export type ParsedUpdateManualBookingInput = z.infer<typeof updateManualBookingSchema>;

export type InviteSummary = {
  id: string;
  guestUrl: string | null;
  checkIn: string;
  checkOut: string;
  purpose: Purpose;
  status: InviteStatus | "expired" | "revoked";
  expectedGuestCount: number;
  expiresAt: string;
  createdAt: string;
  hostex?: {
    channelType: string;
    status:
      | "scheduled"
      | "sending"
      | "sent"
      | "confirmed"
      | "retry_wait"
      | "blocked"
      | "unknown"
      | "cancelled"
      | "skipped_submitted";
    dueAt: string;
    attempts: number;
    sentAt?: string | null;
    confirmedAt?: string | null;
    lastError?: string | null;
  };
  booking?: {
    id: string;
    guestName?: string | null;
    channelType: string;
    stayCode: string;
  } | null;
};

export type BookingRegistration = {
  invite: InviteSummary;
  submission?: SubmissionSummary | null;
  deliveries: Array<{
    id: string;
    kind: "automated" | "manual" | "email";
    /** Recipient, for email deliveries. */
    to?: string | null;
    status: InviteSummary["hostex"] extends infer T ? (T extends { status: infer S } ? S : string) : string;
    attempts: number;
    sentAt?: string | null;
    confirmedAt?: string | null;
    lastError?: string | null;
  }>;
};

export type BookingSummary = {
  id: string;
  reservationCode: string;
  stayCode: string;
  propertyId: number;
  channelType: string;
  status: string;
  guestName?: string | null;
  guestEmail?: string | null;
  guestPhone?: string | null;
  numberOfGuests?: number | null;
  conversationId?: string | null;
  checkIn: string;
  checkOut: string;
  lastSyncedAt: string;
  registrationStatus: "needs_registration" | "pending" | "review" | "done" | "rejected";
  registrationCount: number;
};

export type BookingDetail = BookingSummary & {
  channelId?: string | null;
  listingId?: string | null;
  numberOfAdults?: number | null;
  numberOfChildren?: number | null;
  numberOfInfants?: number | null;
  numberOfPets?: number | null;
  bookedAt?: string | null;
  cancelledAt?: string | null;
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
  registrations: BookingRegistration[];
};

export type HostexAutomationStatus = {
  webhookVerified: boolean;
  webhookVerifiedAt: string | null;
  automationEnabled: boolean;
};

export type SubmissionSummary = {
  id: string;
  guestEmail: string;
  checkIn: string;
  checkOut: string;
  status: SubmissionStatus;
  createdAt: string;
};

export type GuestFileView = {
  id: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  url: string;
};

export type EntrancePassChatDelivery = {
  id: string;
  status: string;
  message: string;
  emailSentAt: string | null;
  sentAt: string | null;
  createdAt: string;
  lastError: string | null;
};

export type SubmissionDetail = SubmissionSummary & {
  entrancePassUrl?: string | null;
  chatDeliveries?: EntrancePassChatDelivery[];
  buildingCode: BuildingCode;
  unitNumber: string;
  purpose: Purpose;
  ownerName: string;
  ownerContact: string;
  guests: Array<{
    id: string;
    fullName: string;
    age: number | null;
    requiresId: boolean;
    files: GuestFileView[];
  }>;
  aiReview?: {
    status: "pending" | "checking" | "passed" | "rejected" | "review_required";
    model: string;
    checkedAt?: string | null;
    notificationSentAt?: string | null;
    notificationError?: string | null;
    error?: string | null;
    results: Array<{
      guestId: string;
      enteredName: string;
      extractedName?: string | null;
      extractedNames?: string[];
      matchedName?: string | null;
      verdict: "match" | "clear_mismatch" | "uncertain";
      confidence: number;
      reason: string;
    }>;
  } | null;
};

export type EmailTemplate = {
  subject: string;
  html: string;
};

export const EMAIL_TEMPLATE_KINDS = ["tenant", "visitorViewing"] as const;
export type EmailTemplateKind = (typeof EMAIL_TEMPLATE_KINDS)[number];
export type EmailTemplateSet = Record<EmailTemplateKind, EmailTemplate>;

export type SettingsStatus = {
  autoQueue: boolean;
  aiIdCheck: {
    enabled: boolean;
    configured: boolean;
    model: string;
    reviewEmail: string;
  };
  connected: boolean;
  hasStorageState: boolean;
  pendingVerification: boolean;
  expired: boolean;
  connectedAt?: string;
  accountEmail?: string;
  lastCheck?: {
    checkedAt: string;
    valid: boolean;
    message: string;
    currentUrl?: string;
  } | null;
  email: {
    configured: boolean;
    mode: "agentmail_api";
  };
  googleRecovery: {
    configured: boolean;
    enabled: boolean;
    state: "idle" | "recovering" | "manual_required";
    expectedAccount: string;
    incidentId?: string;
    lastAttemptAt?: string;
    lastSuccessAt?: string;
    lastError?: string;
    leaseUntil?: string;
    alertDelivery: {
      attempts: number;
      sentAt?: string;
      error?: string;
    };
  };
};
