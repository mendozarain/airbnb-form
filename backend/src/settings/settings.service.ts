import type { EmailTemplate, EmailTemplateKind, EmailTemplateSet, Purpose } from "@cozy-d-714/shared";
import { badRequest } from "../common/errors.js";
import type { FirestoreDb } from "../db/firestore.js";
import {
  DEFAULT_EMAIL_TEMPLATE,
  DEFAULT_VISITOR_VIEWING_EMAIL_TEMPLATE,
  type EmailService
} from "../automation/email.service.js";
import type { GoogleSessionService } from "./google-session.service.js";
import type { GoogleSessionRecoveryService } from "./google-session-recovery.service.js";

const TEMPLATE_KEYS: Record<EmailTemplateKind, string> = {
  tenant: "email_template_tenant",
  visitorViewing: "email_template_visitor_viewing"
};
const LEGACY_TENANT_TEMPLATE_KEY = "email_template";
const AUTO_QUEUE_KEY = "auto_queue";
const AI_ID_CHECK_KEY = "ai_id_check_enabled";
const AI_REVIEW_EMAIL_KEY = "ai_review_email";

export const AI_REVIEW_MODEL = "gemini-3.1-flash-lite";
export const DEFAULT_AI_REVIEW_EMAIL = "mendozarhainne@gmail.com";

export function emailTemplateKindForPurpose(purpose: Purpose): EmailTemplateKind {
  return purpose === "Tenant" ? "tenant" : "visitorViewing";
}

export class SettingsService {
  constructor(
    private readonly db: FirestoreDb,
    private readonly google: GoogleSessionService,
    private readonly email: EmailService,
    private readonly googleRecovery: GoogleSessionRecoveryService
  ) {}

  async status() {
    const [autoQueue, aiIdCheckEnabled, reviewEmail, google, googleRecovery] = await Promise.all([
      this.isAutoQueueEnabled(),
      this.isAiIdCheckEnabled(),
      this.getAiReviewEmail(),
      this.google.status(),
      this.googleRecovery.status()
    ]);
    return {
      autoQueue,
      aiIdCheck: {
        enabled: aiIdCheckEnabled,
        configured: Boolean(process.env.GCP_VERTEX_PROJECT?.trim() || process.env.GEMINI_API_KEY?.trim()),
        model: AI_REVIEW_MODEL,
        reviewEmail
      },
      ...google,
      googleRecovery,
      email: { configured: this.email.configured(), mode: "agentmail_api" as const }
    };
  }

  async isAutoQueueEnabled() {
    const snap = await this.db.settings.doc(AUTO_QUEUE_KEY).get();
    return snap.data()?.value !== false;
  }

  async setAutoQueue(enabled: boolean) {
    await this.db.settings.doc(AUTO_QUEUE_KEY).set({
      key: AUTO_QUEUE_KEY,
      value: enabled,
      updatedAt: new Date().toISOString()
    });
    return { autoQueue: enabled };
  }

  async isAiIdCheckEnabled() {
    const snap = await this.db.settings.doc(AI_ID_CHECK_KEY).get();
    return snap.data()?.value !== false;
  }

  async getAiReviewEmail() {
    const snap = await this.db.settings.doc(AI_REVIEW_EMAIL_KEY).get();
    const val = snap.data()?.value;
    return typeof val === "string" && val.trim() ? val.trim() : DEFAULT_AI_REVIEW_EMAIL;
  }

  async setAiIdCheck(enabled: boolean, rawReviewEmail: string) {
    const reviewEmail = rawReviewEmail.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(reviewEmail)) {
      throw badRequest("A valid AI review email is required");
    }
    const now = new Date().toISOString();
    const batch = this.db.firestore.batch();
    batch.set(this.db.settings.doc(AI_ID_CHECK_KEY), {
      key: AI_ID_CHECK_KEY,
      value: enabled,
      updatedAt: now
    });
    batch.set(this.db.settings.doc(AI_REVIEW_EMAIL_KEY), {
      key: AI_REVIEW_EMAIL_KEY,
      value: reviewEmail,
      updatedAt: now
    });
    await batch.commit();
    return {
      enabled,
      configured: Boolean(process.env.GCP_VERTEX_PROJECT?.trim() || process.env.GEMINI_API_KEY?.trim()),
      model: AI_REVIEW_MODEL,
      reviewEmail
    };
  }

  async getEmailTemplates(): Promise<EmailTemplateSet> {
    const [tenant, legacyTenant, visitorViewing] = await Promise.all([
      this.db.settings.doc(TEMPLATE_KEYS.tenant).get(),
      this.db.settings.doc(LEGACY_TENANT_TEMPLATE_KEY).get(),
      this.db.settings.doc(TEMPLATE_KEYS.visitorViewing).get()
    ]);

    return {
      tenant: normaliseTemplate(tenant.data()?.value ?? legacyTenant.data()?.value, DEFAULT_EMAIL_TEMPLATE),
      visitorViewing: visitTemplate(
        normaliseTemplate(visitorViewing.data()?.value, DEFAULT_VISITOR_VIEWING_EMAIL_TEMPLATE)
      )
    };
  }

  async getEmailTemplate(purpose: Purpose = "Tenant") {
    const templates = await this.getEmailTemplates();
    return templates[emailTemplateKindForPurpose(purpose)];
  }

  async saveEmailTemplateForKind(kind: EmailTemplateKind, template: EmailTemplate | null | undefined) {
    const validated = validateTemplate(template);
    const value = kind === "visitorViewing" ? visitTemplate(validated) : validated;
    await this.db.settings.doc(TEMPLATE_KEYS[kind]).set({
      key: TEMPLATE_KEYS[kind],
      value,
      updatedAt: new Date().toISOString()
    });
    return value;
  }

  async saveEmailTemplate(template: EmailTemplate | null | undefined) {
    return this.saveEmailTemplateForKind("tenant", template);
  }
}

function normaliseTemplate(value: unknown, fallback: EmailTemplate): EmailTemplate {
  const template = value as Partial<EmailTemplate> | null | undefined;
  return {
    subject: template?.subject?.trim() || fallback.subject,
    html: template?.html?.trim() || fallback.html
  };
}

function validateTemplate(template: EmailTemplate | null | undefined): EmailTemplate {
  if (!template || typeof template.subject !== "string" || typeof template.html !== "string") {
    throw badRequest("Subject and HTML are required");
  }
  const subject = template.subject.trim();
  const html = template.html.trim();
  if (!subject || !html) throw badRequest("Subject and HTML are required");
  if (subject.length > 180) throw badRequest("Subject must be 180 characters or fewer");
  if (html.length > 60000) throw badRequest("HTML body is too large");
  return { subject, html };
}

export function visitTemplate(template: EmailTemplate): EmailTemplate {
  const wording = (value: string) =>
    value
      .replace(/upcoming stay at/gi, "upcoming visit to")
      .replace(/upcoming stay/gi, "upcoming visit")
      .replace(/stay details/gi, "visit details")
      .replace(/your stay/gi, "your visit")
      .replace(/check-in guide/gi, "visit guide")
      .replace(/how to check in/gi, "Arrival directions")
      .replace(/check-in instructions/gi, "visit directions")
      .replace(/check-in details/gi, "visit details");
  return { subject: wording(template.subject), html: wording(template.html) };
}
