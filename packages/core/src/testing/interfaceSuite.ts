/**
 * Contract tests for any `WalletCore`. They check behaviour the interface promises, not how MockCore does it, so the
 * same suite runs against `SdkCore` on dev. Every result goes through `assertNoKeyMaterial` (see `withKeyAudit`).
 */
import { afterEach, describe, expect, it, type TestContext } from "vitest";
import type { AcceptProgress, CardView, WalletCore } from "../wallet-core";
import { withKeyAudit } from "./keyAudit";

export type SuiteScenario = "new-person" | "has-cards" | "recovery-waiting" | "recovery-alert";

export type SuiteInviteCase =
  | "ok" | "ok-existing" | "ok-no-services" | "ok-redirect" | "could-not-verify" | "expired" | "full" | "unavailable" | "slow" | "passkey-cancelled" | "passkey-unsupported";
export type SuiteLoginCase = "ok" | "ok-two-cards" | "ok-name" | "ok-warning" | "no-match" | "dropped" | "unavailable" | "expired-on-approve" | "passkey-cancelled";

export interface SuiteCaps {
  /** A link per outcome. Leave a case out and its tests are skipped. */
  links: { invites: Partial<Record<SuiteInviteCase, string>>; logins: Partial<Record<SuiteLoginCase, string>> };
  /** Moves time forward when the core runs on a manual clock. Without it the suite waits in real time. */
  advance?: (ms: number) => Promise<void>;
  /** Real-time wait limit per condition, in ms. Default 5000. */
  timeoutMs?: number;
  /**
   * Methods this core refuses with a typed `NotImplementedError` (SdkCore, until the plan step that builds them). Where a
   * test calls one, it asserts exactly that refusal instead of the result, and skips only the checks that depend on
   * that result. Every other check in the test still runs. MockCore lists none.
   */
  notImplemented?: ReadonlySet<NotImplementedEntry>;
}

/** A method, or the one branch of a method that is refused while the rest of it works. */
export type NotImplementedEntry = keyof WalletCore | "acceptInvite:existing-wallet";

export type MakeCore = (opts: { scenario: SuiteScenario }) => WalletCore | null | Promise<WalletCore | null>;

const CARD_KINDS = ["checking", "verified", "limited", "ended", "could-not-check"];
const sleepReal = (ms: number): Promise<void> => new Promise((r) => (globalThis as unknown as { setTimeout(f: () => void, ms: number): unknown }).setTimeout(r, ms));

export function runWalletCoreSuite(name: string, makeCore: MakeCore, caps: SuiteCaps): void {
  const timeout = caps.timeoutMs ?? 5000;
  const audits: { violations: string[] }[] = [];
  const unsubs: (() => void)[] = [];

  async function open(ctx: TestContext, scenario: SuiteScenario): Promise<WalletCore> {
    const raw = await makeCore({ scenario });
    if (!raw) return ctx.skip() as never;
    const a = withKeyAudit(raw);
    audits.push(a);
    return a.core;
  }
  async function waitFor(pred: () => Promise<boolean> | boolean): Promise<void> {
    let waited = 0;
    while (!(await pred())) {
      if (waited >= (caps.advance ? 120_000 : timeout)) throw new Error("waitFor: condition not met in time");
      if (caps.advance) await caps.advance(250);
      else await sleepReal(50);
      waited += caps.advance ? 250 : 50;
    }
  }
  const ni = (method: NotImplementedEntry): boolean => caps.notImplemented?.has(method) === true;
  const expectNotImplemented = (p: Promise<unknown>): Promise<void> => expect(p).rejects.toMatchObject({ name: "NotImplementedError" });
  const link = (kind: "invites" | "logins", c: string, ctx: TestContext): string => {
    const l = (caps.links[kind] as Record<string, string | undefined>)[c];
    return l ?? (ctx.skip() as never);
  };

  afterEach(() => {
    for (const u of unsubs.splice(0)) u();
    for (const a of audits.splice(0)) expect(a.violations).toEqual([]);
  });

  describe(`WalletCore contract: ${name}`, () => {
    it("getStartupState agrees with listCards", async (ctx) => {
      for (const scenario of ["new-person", "has-cards"] as const) {
        const core = await open(ctx, scenario);
        const [startup, cards] = await Promise.all([core.getStartupState(), core.listCards()]);
        if (cards.length === 0) expect(startup.wallet === "none" || startup.wallet === "recovering").toBe(true);
        else expect(startup).toEqual({ wallet: "ready", cardCount: cards.length });
      }
    });

    it("recovering startup carries readyAt", async (ctx) => {
      const core = await open(ctx, "recovery-waiting");
      const s = await core.getStartupState();
      expect(s.wallet).toBe("recovering");
      if (s.wallet === "recovering") expect(Number.isNaN(Date.parse(s.readyAt))).toBe(false);
    });

    it("card reads return members of their unions", async (ctx) => {
      const core = await open(ctx, "has-cards");
      const cards = await core.listCards();
      expect(cards.length).toBeGreaterThan(0);
      for (const c of cards) {
        expect(CARD_KINDS).toContain(c.status.kind);
        expect(typeof c.face.communityName).toBe("string");
        expect(await core.getCard(c.id)).toEqual(c);
        const sv = await core.listServices(c.id);
        expect(["ok", "none", "could-not-load"]).toContain(sv.status);
        if (sv.status === "ok") expect(c.hasServices).toBe(true);
        const info = await core.getCardInfo(c.id);
        expect(info?.card.id).toBe(c.id);
        expect(info?.trust.steps.at(-1)?.kind).toBe("root");
        await core.recheckCard(c.id);
      }
      expect(await core.getCard("0xnot-a-card")).toBeUndefined();
      expect(await core.getCardInfo("0xnot-a-card")).toBeUndefined();
    });

    it("names: list, add, set, and reject unusable ones without throwing", async (ctx) => {
      const core = await open(ctx, "has-cards");
      const card = (await core.listCards())[0] as CardView;
      expect(await core.addName("")).toEqual({ status: "invalid-name" });
      expect(await core.setCardName(card.id, "   ")).toEqual({ status: "invalid-name" });
      expect((await core.addName("Lena O.")).status).toBe("ok");
      expect((await core.listNames()).some((n) => n.name === "Lena O.")).toBe(true);
      expect((await core.setCardName(card.id, "Lena O.")).status).toBe("ok");
    });

    it("watch* call the listener once on subscribe; unsubscribe is idempotent", async (ctx) => {
      const core = await open(ctx, "has-cards");
      const counts = { cards: 0, backup: 0, recovery: 0 };
      const u1 = core.watchCards(() => counts.cards++);
      const u2 = core.watchBackupStatus(() => counts.backup++);
      const u3 = core.watchRecovery(() => counts.recovery++);
      await sleepReal(0);
      expect(counts).toEqual({ cards: 1, backup: 1, recovery: 1 });
      for (const u of [u1, u2, u3]) {
        u();
        expect(() => u()).not.toThrow();
      }
      // A change after unsubscribing reaches nobody.
      const inviteLink = caps.links.invites.ok;
      if (inviteLink) {
        const r = await core.reviewInvite(inviteLink);
        if (r.status === "ok") {
          const accept = core.acceptInvite(r.invite.id, { displayName: "Lena Ortiz" });
          if (r.invite.walletMode === "existing" && ni("acceptInvite:existing-wallet")) await expectNotImplemented(accept);
          else await accept;
        }
        expect(counts.cards).toBe(1);
      }
    });

    it("accepting an invite adds a card that ends Verified, with progress in order", async (ctx) => {
      for (const [c, scenario, expected] of [
        ["ok", "new-person", ["setting-up", "creating-card", "checking-with-community", "done"]],
        ["ok-existing", "has-cards", ["creating-card", "checking-with-community", "done"]],
      ] as const) {
        const core = await open(ctx, scenario);
        const before = await core.listCards();
        const review = await core.reviewInvite(link("invites", c, ctx));
        if (review.status !== "ok") throw new Error(`review of ${c} was ${review.status}`);
        expect(review.invite.walletMode).toBe(c === "ok" ? "new" : "existing");
        const steps: AcceptProgress[] = [];
        if (c === "ok-existing" && ni("acceptInvite:existing-wallet")) {
          await expectNotImplemented(core.acceptInvite(review.invite.id, { displayName: "Lena Ortiz" }, (p) => steps.push(p)));
          expect(await core.listCards()).toHaveLength(before.length);
          continue;
        }
        const res = await core.acceptInvite(review.invite.id, { displayName: "Lena Ortiz" }, (p) => steps.push(p));
        if (res.status !== "ok") throw new Error(`accept was ${res.status}`);
        expect(steps.map((s) => s.step).filter((s, i, a) => a.indexOf(s) === i)).toEqual(expected);
        const after = await core.listCards();
        expect(after.length).toBe(before.length + 1);
        expect(after.some((x) => x.id === res.card.id)).toBe(true);
        expect((await core.getStartupState()).wallet).toBe("ready");
        await waitFor(async () => (await core.getCard(res.card.id))?.status.kind === "verified");
        expect((await core.getCard(res.card.id))?.face.holderName).toBe("Lena Ortiz");
      }
    });

    it("invite outcomes: could-not-verify, expired, full, unavailable", async (ctx) => {
      const core = await open(ctx, "has-cards");
      for (const c of ["could-not-verify", "expired", "full", "unavailable"] as const) {
        const l = caps.links.invites[c];
        if (!l) continue;
        expect((await core.reviewInvite(l)).status).toBe(c);
      }
      expect(["could-not-verify", "unavailable"]).toContain((await core.reviewInvite("not a link")).status);
    });

    it("invite variants: no services, redirect", async (ctx) => {
      const core = await open(ctx, "new-person");
      const none = caps.links.invites["ok-no-services"];
      if (none) {
        const r = await core.reviewInvite(none);
        expect(r.status === "ok" && r.invite.services.length).toBe(0);
      }
      const red = caps.links.invites["ok-redirect"];
      if (red) {
        const r = await core.reviewInvite(red);
        if (r.status !== "ok") throw new Error("redirect invite did not review");
        expect(r.invite.redirect?.host).toBeTruthy();
        const a = await core.acceptInvite(r.invite.id, { displayName: "Lena Ortiz" });
        expect(a.status === "ok" && a.redirect !== undefined).toBe(true);
      }
    });

    it("a dismissed or unsupported passkey creates nothing", async (ctx) => {
      // A core that cannot stage these (no link for either) skips rather than passing without a check.
      if (!caps.links.invites["passkey-cancelled"] && !caps.links.invites["passkey-unsupported"]) return ctx.skip();
      for (const c of ["passkey-cancelled", "passkey-unsupported"] as const) {
        const l = caps.links.invites[c];
        if (!l) continue;
        const core = await open(ctx, "new-person");
        const r = await core.reviewInvite(l);
        if (r.status !== "ok") throw new Error("review failed");
        expect((await core.acceptInvite(r.invite.id, { displayName: "Lena Ortiz" })).status).toBe(c);
        expect(await core.listCards()).toHaveLength(0);
      }
    });

    it("a slow accept reports stalled and still finishes", async (ctx) => {
      const l = caps.links.invites.slow;
      if (!l || !caps.advance) return ctx.skip();
      const core = await open(ctx, "new-person");
      const r = await core.reviewInvite(l);
      if (r.status !== "ok") throw new Error("review failed");
      const steps: AcceptProgress[] = [];
      let done = false;
      const p = core.acceptInvite(r.invite.id, { displayName: "Lena Ortiz" }, (s) => steps.push(s)).then((x) => ((done = true), x));
      await caps.advance(1000);
      expect(done).toBe(false);
      await waitFor(() => steps.some((s) => s.stalled));
      expect(steps.find((s) => s.stalled)?.step).toBe("creating-card");
      await waitFor(() => done);
      expect((await p).status).toBe("ok");
    });

    it("login: open, approve, deliver", async (ctx) => {
      const core = await open(ctx, "has-cards");
      const o = await core.openLoginRequest({ url: link("logins", "ok", ctx) });
      if (o.status !== "ok") throw new Error(`open was ${o.status}`);
      expect(o.request.cards.map((c) => c.id)).toContain(o.request.defaultCardId);
      expect(o.request.warnings).toEqual([]);
      if (ni("approveLogin")) return expectNotImplemented(core.approveLogin(o.request.id, { cardId: o.request.defaultCardId }));
      const a = await core.approveLogin(o.request.id, { cardId: o.request.defaultCardId });
      if (a.status !== "ok") throw new Error(`approve was ${a.status}`);
      expect(["form-post", "show-code"]).toContain(a.delivery.kind);
    });

    it("login variants", async (ctx) => {
      if (!caps.links.logins["ok-two-cards"] && !caps.links.logins["ok-name"] && !caps.links.logins["ok-warning"]) return ctx.skip();
      const core = await open(ctx, "has-cards");
      const two = caps.links.logins["ok-two-cards"];
      if (two) {
        const o = await core.openLoginRequest({ url: two });
        expect(o.status === "ok" && o.request.cards.length).toBe(2);
      }
      const nm = caps.links.logins["ok-name"];
      if (nm) {
        const o = await core.openLoginRequest({ url: nm });
        expect(o.status === "ok" && o.request.shares.some((s) => s.kind === "name")).toBe(true);
      }
      const w = caps.links.logins["ok-warning"];
      if (w) {
        const o = await core.openLoginRequest({ url: w });
        expect(o.status === "ok" && o.request.warnings.length > 0).toBe(true);
      }
    });

    it("login outcomes that are not success resolve and never throw", async (ctx) => {
      const core = await open(ctx, "has-cards");
      const nm = caps.links.logins["no-match"];
      if (nm) {
        const o = await core.openLoginRequest({ url: nm });
        if (o.status !== "no-matching-card") throw new Error(`got ${o.status}`);
        await expect(core.declineLogin(o.id)).resolves.toBeUndefined();
      }
      for (const c of ["dropped", "unavailable"] as const) {
        const l = caps.links.logins[c];
        if (l) expect((await core.openLoginRequest({ url: l })).status).toBe(c);
      }
      expect(["dropped", "unavailable"]).toContain((await core.openLoginRequest({ url: "not a link" })).status);
      for (const c of ["expired-on-approve", "passkey-cancelled"] as const) {
        const l = caps.links.logins[c];
        if (!l) continue;
        const o = await core.openLoginRequest({ url: l });
        if (o.status !== "ok") throw new Error(`got ${o.status}`);
        const a = await core.approveLogin(o.request.id, { cardId: o.request.defaultCardId });
        expect(a.status).toBe(c === "expired-on-approve" ? "expired" : "passkey-cancelled");
      }
    });

    it("a declined login does not throw, and cannot then be approved as ok", async (ctx) => {
      const core = await open(ctx, "has-cards");
      const o = await core.openLoginRequest({ url: link("logins", "ok", ctx) });
      if (o.status !== "ok") throw new Error("open failed");
      await expect(core.declineLogin(o.request.id)).resolves.toBeUndefined();
      const a = await core.approveLogin(o.request.id, { cardId: o.request.defaultCardId });
      expect(a.status).not.toBe("ok");
    });

    it("service login resolves to a union member", async (ctx) => {
      const core = await open(ctx, "has-cards");
      const cards = await core.listCards();
      const withSvc = cards.find((c) => c.hasServices);
      if (withSvc) {
        const sv = await core.listServices(withSvc.id);
        if (sv.status === "ok" && sv.services[0]) expect((await core.startServiceLogin(withSvc.id, sv.services[0].id)).status).toBe("ok");
      }
      expect((await core.startServiceLogin("0xnone", "nothing")).status).toBe("not-found");
      expect((await core.listServices("0xnone")).status).toBe("not-found");
    });

    it("finishing a recovery that was never started says so, with or without the holder's confirmation", async (ctx) => {
      const core = await open(ctx, "has-cards");
      expect((await core.finishRecovery()).status).toBe("no-recovery");
      expect((await core.finishRecovery({ acceptLossOfCardsSinceBackup: true })).status).toBe("no-recovery");
    });

    it("with no unfinished accept, resuming says so and changes nothing", async (ctx) => {
      const core = await open(ctx, "has-cards");
      const before = await core.listCards();
      expect(await core.resumeAcceptInvite()).toEqual({ status: "nothing-to-resume" });
      expect(await core.listCards()).toHaveLength(before.length);
      expect((await core.getStartupState()).wallet).toBe("ready");
    });

    it("completing a backup resolves to a union member; saved means the status is not incomplete", async (ctx) => {
      const core = await open(ctx, "has-cards");
      const r = core.completeBackup();
      if (ni("completeBackup")) return expectNotImplemented(r);
      const done = await r;
      expect(["saved", "passkey-cancelled", "failed"]).toContain(done.status);
      if (done.status === "saved") expect((await core.getBackupStatus()).passkeyBackup).toBe("saved");
    });

    it("backup status, alert contacts and extra backups", async (ctx) => {
      const core = await open(ctx, "has-cards");
      const b = await core.getBackupStatus();
      expect(["saved", "incomplete", "none"]).toContain(b.passkeyBackup);
      expect(["hardware", "software"]).toContain(b.keyProtection);
      expect((await core.setAlertContact("email", "not an email")).status).toBe("invalid-contact");
      if (ni("setAlertContact")) await expectNotImplemented(core.setAlertContact("text", "+44 7700 900123"));
      else expect((await core.setAlertContact("text", "+44 7700 900123")).status).toBe("ok");
      if (ni("addSecurityKeyBackup")) await expectNotImplemented(core.addSecurityKeyBackup());
      else expect((await core.addSecurityKeyBackup()).status).toBe("ok");
      if (ni("addPaperBackup")) await expectNotImplemented(core.addPaperBackup());
      else expect((await core.addPaperBackup()).status).toBe("ok");
      const after = await core.getBackupStatus();
      if (!ni("addSecurityKeyBackup")) expect(after.securityKey).toBe("added");
      if (!ni("addPaperBackup")) expect(after.paperBackup).toBe("added");
    });

    it("removing the last alert contact is refused", async (ctx) => {
      const core = await open(ctx, "has-cards");
      const b = await core.getBackupStatus();
      const set = (["email", "text", "trustedContact"] as const).filter((k) => b.alerts[k] !== null);
      // No contact to remove (SdkCore cannot read them yet): skipped, not passed.
      if (set.length === 0) return ctx.skip();
      for (const k of set.slice(1)) await core.setAlertContact(k === "trustedContact" ? "trusted-contact" : k, null);
      const last = set[0];
      if (last) expect((await core.setAlertContact(last === "trustedContact" ? "trusted-contact" : last, null)).status).toBe("last-contact");
    });

    it("recovery in progress: waiting is too early; another person's can be cancelled", async (ctx) => {
      const w = await open(ctx, "recovery-waiting");
      let state: unknown;
      unsubs.push(w.watchRecovery((s) => (state = s)));
      await sleepReal(0);
      expect((state as { kind: string }).kind).toBe("waiting");
      const f = await w.finishRecovery();
      expect(f.status).toBe("too-early");
      if (f.status === "too-early") expect(f.retryAfterSeconds).toBeGreaterThan(0);

      const a = await open(ctx, "recovery-alert");
      const alert = (await a.getBackupStatus()).recoveryInProgress;
      expect(alert).toBeDefined();
      expect((await a.cancelRecovery(alert?.id ?? "")).status).toBe("cancelled");
      expect((await a.getBackupStatus()).recoveryInProgress).toBeUndefined();
      expect((await a.cancelRecovery("recovery-that-does-not-exist")).status).toBe("already-finished");
    });

    it("beginRecovery results are union members", async (ctx) => {
      const core = await open(ctx, "new-person");
      const r = await core.beginRecovery("none");
      expect(["waiting", "recovered", "no-backup-found", "cancelled-by-user", "failed"]).toContain(r.status);
    });

    it("support: bug reports and notification preference resolve", async (ctx) => {
      const core = await open(ctx, "has-cards");
      if (ni("submitBugReport")) await expectNotImplemented(core.submitBugReport({ description: "The stack looks odd." }));
      else expect(["sent", "failed"]).toContain((await core.submitBugReport({ description: "The stack looks odd." })).status);
      const c = (await core.listCards())[0] as CardView;
      await expect(core.setNotificationPreference(c.id, true)).resolves.toBeUndefined();
      expect(await core.getOthersCard("0xnobody")).toBeUndefined();
    });
  });
}
