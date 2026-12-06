import {
  DEFAULT_EMAIL_TEMPLATE,
  DEFAULT_VISITOR_VIEWING_EMAIL_TEMPLATE
} from "../automation/email.service.js";
import { HttpError } from "../common/errors.js";
import { createMemoryFirestoreDb } from "../db/firestore.mock.js";
import { emailTemplateKindForPurpose, SettingsService } from "./settings.service.js";

describe("SettingsService email templates", () => {
  it("defaults auto queue to on and preserves an explicit off setting", async () => {
    await expect((await createService({})).isAutoQueueEnabled()).resolves.toBe(true);
    await expect((await createService({ auto_queue: false })).isAutoQueueEnabled()).resolves.toBe(false);
  });

  it("saves the auto queue setting", async () => {
    const service = await createService({});
    await expect(service.setAutoQueue(false)).resolves.toEqual({ autoQueue: false });
    await expect(service.isAutoQueueEnabled()).resolves.toBe(false);
  });

  it("defaults AI ID checks and review email, then saves both settings", async () => {
    const service = await createService({});
    await expect(service.isAiIdCheckEnabled()).resolves.toBe(true);
    await expect(service.getAiReviewEmail()).resolves.toBe("mendozarhainne@gmail.com");
    await expect(service.setAiIdCheck(false, " Review@Example.com ")).resolves.toMatchObject({
      enabled: false,
      reviewEmail: "review@example.com",
      model: "gemini-3.1-flash-lite"
    });
    await expect(service.isAiIdCheckEnabled()).resolves.toBe(false);
    await expect(service.getAiReviewEmail()).resolves.toBe("review@example.com");
  });

  it("maps Tenant separately and shares Visitor of Tenant with Viewing", () => {
    expect(emailTemplateKindForPurpose("Tenant")).toBe("tenant");
    expect(emailTemplateKindForPurpose("Visitor of Tenant")).toBe("visitorViewing");
    expect(emailTemplateKindForPurpose("Viewing")).toBe("visitorViewing");
  });

  it("uses explicit templates, then the legacy Tenant fallback, then defaults", async () => {
    const legacy = { subject: "Legacy tenant", html: "<p>Complete guide</p>" };
    const visitor = { subject: "Visit", html: "<p>Visit essentials</p>" };
    const service = await createService({
      email_template: legacy,
      email_template_visitor_viewing: visitor
    });

    await expect(service.getEmailTemplates()).resolves.toEqual({
      tenant: legacy,
      visitorViewing: visitor
    });
    await expect(service.getEmailTemplate("Viewing")).resolves.toEqual(visitor);

    const defaults = await createService({});
    await expect(defaults.getEmailTemplates()).resolves.toEqual({
      tenant: DEFAULT_EMAIL_TEMPLATE,
      visitorViewing: DEFAULT_VISITOR_VIEWING_EMAIL_TEMPLATE
    });
  });

  it("saves each template independently and keeps the singular alias Tenant-compatible", async () => {
    const service = await createService({});
    const tenant = { subject: "Tenant", html: "<p>Tenant guide</p>" };
    const visitor = { subject: "Visitor", html: "<p>Visitor essentials</p>" };

    await service.saveEmailTemplateForKind("visitorViewing", visitor);
    await service.saveEmailTemplate(tenant);
    await expect(service.getEmailTemplates()).resolves.toEqual({ tenant, visitorViewing: visitor });
  });

  it("normalizes legacy non-tenant copy on load and save while preserving tenant copy", async () => {
    const legacy = {
      subject: "Your upcoming stay and check-in guide",
      html: "<h1>Your upcoming stay at Building D</h1><p>Check-in instructions and stay details</p><a href='https://example.com'>Directions</a>"
    };
    const service = await createService({
      email_template_tenant: legacy,
      email_template_visitor_viewing: legacy
    });
    expect(await service.getEmailTemplate("Tenant")).toEqual(legacy);
    for (const purpose of ["Visitor of Tenant", "Viewing"] as const) {
      const template = await service.getEmailTemplate(purpose);
      expect(template.subject).toBe("Your upcoming visit and visit guide");
      expect(template.html).toContain("Your upcoming visit to Building D");
      expect(template.html).toContain("https://example.com");
      expect(template.html).not.toMatch(/upcoming stay|check-in instructions|stay details/i);
    }
    const saved = await service.saveEmailTemplateForKind("visitorViewing", legacy);
    expect(saved.subject).toBe("Your upcoming visit and visit guide");
  });

  it("rejects an empty template", async () => {
    const service = await createService({});
    await expect(
      service.saveEmailTemplateForKind("tenant", { subject: "", html: "<p>Guide</p>" })
    ).rejects.toBeInstanceOf(HttpError);
  });
});

async function createService(values: Record<string, unknown>) {
  const { db } = createMemoryFirestoreDb();
  const now = new Date().toISOString();
  for (const [key, value] of Object.entries(values)) {
    await db.settings.doc(key).set({ key, value, updatedAt: now });
  }
  return new SettingsService(db, {} as never, {} as never, {} as never);
}
