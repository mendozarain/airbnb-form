import { conflict } from "../common/errors.js";
import type { FirestoreDb } from "../db/firestore.js";
import type { JobDispatcher } from "../jobs/job.dispatcher.js";
import type { EmailService } from "../automation/email.service.js";
import { numberedSteps, renderAlertEmail } from "../automation/email-layout.js";
import { type BrowserUseClient, expectedGoogleAccount, sanitizeBrowserUseError } from "./browser-use.client.js";
import type { GoogleSessionService } from "./google-session.service.js";

const ENABLED_KEY = "google_auto_recovery_enabled";
const STATE_KEY = "google_recovery_state";
const LEASE_MS = 4 * 60_000;
const AI_REVIEW_EMAIL_KEY = "ai_review_email";
const DEFAULT_AI_REVIEW_EMAIL = "mendozarhainne@gmail.com";

export type GoogleRecoveryState = {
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

type StoredRecovery = Omit<GoogleRecoveryState, "configured" | "enabled" | "expectedAccount"> & {
  attemptId?: string;
};

type RecoveryClaim = StoredRecovery & {
  incidentId: string;
  attemptId: string;
};

export class GoogleSessionRecoveryService {
  constructor(
    private readonly db: FirestoreDb,
    private readonly browserUse: BrowserUseClient,
    private readonly google: GoogleSessionService,
    private readonly email: EmailService,
    private readonly jobs?: JobDispatcher
  ) {}

  async status(): Promise<GoogleRecoveryState> {
    const [enabled, record] = await Promise.all([
      this.isEnabled(),
      this.db.settings.doc(STATE_KEY).get()
    ]);
    const state = parseRecovery(record.data()?.value);
    return {
      configured: this.browserUse.configured(),
      enabled,
      expectedAccount: expectedGoogleAccount(),
      state: state.state,
      incidentId: state.incidentId,
      lastAttemptAt: state.lastAttemptAt,
      lastSuccessAt: state.lastSuccessAt,
      lastError: state.lastError,
      leaseUntil: state.leaseUntil,
      alertDelivery: state.alertDelivery
    };
  }

  async isEnabled() {
    const setting = (await this.db.settings.doc(ENABLED_KEY).get()).data();
    return setting?.value === true;
  }

  async setEnabled(enabled: boolean) {
    await this.db.settings.doc(ENABLED_KEY).set({
      key: ENABLED_KEY,
      value: enabled,
      updatedAt: new Date().toISOString()
    });
    return this.status();
  }

  async queueMayRun() {
    const record = (await this.db.settings.doc(STATE_KEY).get()).data();
    const state = parseRecovery(record?.value);
    return (
      state.state === "idle" ||
      (state.state === "recovering" &&
        (!state.leaseUntil || new Date(state.leaseUntil).getTime() <= Date.now()))
    );
  }

  async maintain() {
    const record = (await this.db.settings.doc(STATE_KEY).get()).data();
    const state = parseRecovery(record?.value);
    if (
      state.state === "manual_required" &&
      state.incidentId &&
      !state.alertDelivery.sentAt &&
      state.alertDelivery.attempts < 3
    ) {
      await this.sendManualAlert(state);
    }
  }

  async recoverIfNeeded(reason: string, force = false) {
    const current = await this.google.loadStorageStateWithVersion();
    if (current) {
      const check = await this.google.verifyStorageState(current.state).catch(() => null);
      if (!check) return { recovered: false, state: await this.status() };
      if (check?.health.valid && check.refreshed) {
        await this.google.refreshActiveState(check.refreshed, current);
        await this.markResolved("Existing Google session passed an independent check.");
        return { recovered: true, state: await this.status() };
      }
    }

    if (!force && !(await this.isEnabled())) {
      const disabledClaim = await this.claimIncident(false);
      if (disabledClaim) {
        await this.requireManual(
          "Automatic Google recovery is disabled.",
          disabledClaim.incidentId,
          reason,
          disabledClaim.attemptId
        );
      }
      return { recovered: false, state: await this.status() };
    }
    if (!this.browserUse.configured()) {
      const incompleteClaim = await this.claimIncident(force);
      if (incompleteClaim) {
        await this.requireManual(
          "Automatic Google recovery configuration is incomplete.",
          incompleteClaim.incidentId,
          reason,
          incompleteClaim.attemptId
        );
      }
      return { recovered: false, state: await this.status() };
    }

    const claim = await this.claimIncident(force);
    if (!claim) return { recovered: false, state: await this.status() };
    const expected = await this.google.loadStorageStateWithVersion();

    try {
      const recovered = await this.browserUse.recoverGoogleSession(() => this.renewLease(claim.attemptId));
      if (recovered.accountEmail !== expectedGoogleAccount()) {
        throw new Error("Recovered session used the wrong Google account");
      }
      const independent = await this.google.verifyStorageState(recovered.storageState);
      if (!independent.health.valid || !independent.refreshed) {
        throw new Error(independent.health.message);
      }
      const promoted = await this.google.saveRecoveredState(independent.refreshed, expected);
      if (!promoted) {
        const newerSession = await this.google.check();
        if (!newerSession.valid) {
          throw new Error("A newer manual session replaced this recovery attempt but did not verify.");
        }
        await this.markResolved("A newer manually verified Google session was kept.");
        return { recovered: true, staleResultDiscarded: true, state: await this.status() };
      }
      await this.google.markHealthy(
        `Google session was recovered automatically as ${expectedGoogleAccount()}.`
      );
      await this.markResolved("Automatic Google recovery succeeded.");
      return { recovered: true, state: await this.status() };
    } catch (error) {
      await this.requireManual(sanitizeBrowserUseError(error), claim.incidentId, reason, claim.attemptId);
      return { recovered: false, state: await this.status() };
    }
  }

  async retry() {
    const state = await this.status();
    if (state.state === "recovering" && state.leaseUntil && new Date(state.leaseUntil) > new Date()) {
      throw conflict("Google recovery is already running");
    }
    return this.recoverIfNeeded("An administrator requested another recovery attempt.", true);
  }

  async markResolved(message = "Google session was verified manually.") {
    const now = new Date().toISOString();
    await this.db.settings.doc(STATE_KEY).set({
      key: STATE_KEY,
      value: stripUndefined({ ...idleState(now), resolution: message }),
      updatedAt: now
    });
    await this.jobs?.enqueue("automation.queue");
  }

  private async claimIncident(force: boolean): Promise<RecoveryClaim | null> {
    const ref = this.db.settings.doc(STATE_KEY);
    return this.db.firestore.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const current = parseRecovery(snap.data()?.value);
      const leaseActive =
        current.state === "recovering" &&
        Boolean(current.leaseUntil) &&
        new Date(current.leaseUntil as string).getTime() > Date.now();
      if (leaseActive || (current.state === "manual_required" && !force)) return null;

      const now = new Date();
      const claimed: RecoveryClaim = {
        state: "recovering",
        incidentId: force ? crypto.randomUUID() : (current.incidentId ?? crypto.randomUUID()),
        attemptId: crypto.randomUUID(),
        lastAttemptAt: now.toISOString(),
        lastSuccessAt: current.lastSuccessAt,
        leaseUntil: new Date(now.getTime() + LEASE_MS).toISOString(),
        alertDelivery: { attempts: 0 }
      };
      tx.set(ref, { key: STATE_KEY, value: stripUndefined(claimed), updatedAt: now.toISOString() });
      return claimed;
    });
  }

  private async renewLease(attemptId: string) {
    const ref = this.db.settings.doc(STATE_KEY);
    await this.db.firestore.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const current = parseRecovery(snap.data()?.value);
      if (!snap.exists || current.attemptId !== attemptId || current.state !== "recovering") {
        throw new Error("Google recovery was superseded by another session check");
      }
      tx.set(ref, {
        key: STATE_KEY,
        value: stripUndefined({
          ...current,
          leaseUntil: new Date(Date.now() + LEASE_MS).toISOString()
        }),
        updatedAt: new Date().toISOString()
      });
    });
  }

  private async requireManual(
    error: string,
    incidentId: string = crypto.randomUUID(),
    context?: string,
    expectedAttemptId?: string
  ) {
    const safeError = sanitizeBrowserUseError(error);
    const ref = this.db.settings.doc(STATE_KEY);
    const next = await this.db.firestore.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const current = parseRecovery(snap.data()?.value);
      if (expectedAttemptId && current.attemptId !== expectedAttemptId) return null;
      const sameIncident = current.incidentId === incidentId;
      const value: StoredRecovery = {
        state: "manual_required",
        incidentId,
        lastAttemptAt: current.lastAttemptAt ?? new Date().toISOString(),
        lastSuccessAt: current.lastSuccessAt,
        lastError: safeError,
        alertDelivery: sameIncident ? current.alertDelivery : { attempts: 0 }
      };
      tx.set(ref, { key: STATE_KEY, value: stripUndefined(value), updatedAt: new Date().toISOString() });
      return value;
    });
    if (next && !next.alertDelivery.sentAt) await this.sendManualAlert(next, context);
  }

  private async sendManualAlert(state: StoredRecovery, context?: string) {
    const [recipientSnap, waitingSnap] = await Promise.all([
      this.db.settings.doc(AI_REVIEW_EMAIL_KEY).get(),
      this.db.submissions.where("status", "==", "queued").get()
    ]);
    const rawRecipient = recipientSnap.data()?.value;
    const recipient =
      typeof rawRecipient === "string" && rawRecipient.trim()
        ? rawRecipient.trim()
        : DEFAULT_AI_REVIEW_EMAIL;
    const waiting = waitingSnap.size;
    const settingsUrl = `${process.env.PUBLIC_APP_URL?.replace(/\/$/, "") ?? ""}/admin/settings`;
    let lastError: string | undefined;

    for (let attempt = state.alertDelivery.attempts + 1; attempt <= 3; attempt += 1) {
      try {
        await this.email.sendMessage({
          to: recipient,
          subject: "Action required: reconnect Google for registration queue",
          html: manualRecoveryEmail({
            error: state.lastError ?? "Automatic recovery could not complete",
            waiting,
            settingsUrl,
            context: context ? sanitizeBrowserUseError(new Error(context)) : undefined
          })
        });
        await this.updateAlert(state.incidentId as string, {
          attempts: attempt,
          sentAt: new Date().toISOString()
        });
        return;
      } catch (error) {
        lastError = sanitizeBrowserUseError(error);
        await this.updateAlert(state.incidentId as string, { attempts: attempt, error: lastError });
        if (attempt < 3) await delay(attempt * 1_000);
      }
    }
    if (lastError) {
      await this.updateAlert(state.incidentId as string, { attempts: 3, error: lastError });
    }
  }

  private async updateAlert(incidentId: string, alertDelivery: StoredRecovery["alertDelivery"]) {
    const ref = this.db.settings.doc(STATE_KEY);
    await this.db.firestore.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const current = parseRecovery(snap.data()?.value);
      if (!snap.exists || current.incidentId !== incidentId) return;
      tx.set(ref, {
        key: STATE_KEY,
        value: stripUndefined({ ...current, alertDelivery }),
        updatedAt: new Date().toISOString()
      });
    });
  }
}

function parseRecovery(value: unknown): StoredRecovery {
  const source = value && typeof value === "object" ? (value as Partial<StoredRecovery>) : {};
  const state = ["idle", "recovering", "manual_required"].includes(source.state ?? "")
    ? (source.state as StoredRecovery["state"])
    : "idle";
  return {
    state,
    incidentId: source.incidentId,
    attemptId: source.attemptId,
    lastAttemptAt: source.lastAttemptAt,
    lastSuccessAt: source.lastSuccessAt,
    lastError: source.lastError,
    leaseUntil: source.leaseUntil,
    alertDelivery: source.alertDelivery ?? { attempts: 0 }
  };
}

function idleState(now: string): StoredRecovery {
  return { state: "idle", lastSuccessAt: now, alertDelivery: { attempts: 0 } };
}

function manualRecoveryEmail(input: {
  error: string;
  waiting: number;
  settingsUrl: string;
  context?: string;
}) {
  const context = input.context
    ? `<p style="margin:0 0 20px;color:#5d6478;font-family:Arial,'Segoe UI',Helvetica,sans-serif;font-size:15px;line-height:22px;"><strong style="color:#0b1a3a;">Queue context:</strong> ${escapeHtml(input.context)}</p>`
    : "";
  return renderAlertEmail({
    title: "Google session needs manual attention",
    intro: `Automatic recovery stopped safely. ${input.waiting} registration(s) are waiting and will not be submitted until Google is reconnected.`,
    bodyHtml: `<p style="margin:0 0 20px;color:#5d6478;font-family:Arial,'Segoe UI',Helvetica,sans-serif;font-size:15px;line-height:22px;"><strong style="color:#0b1a3a;">Reason:</strong> ${escapeHtml(input.error)}</p>${context}${numberedSteps(
      [
        "On your Mac, fully quit Google Chrome.",
        "Run the existing <code>npm run capture:google --workspace backend</code> command with the plain PMO form URL.",
        "Open Settings, upload the JSON file, then click Check session."
      ]
    )}`,
    cta: { href: escapeHtml(input.settingsUrl), label: "Open Settings" }
  });
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function delay(milliseconds: number) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function stripUndefined<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
