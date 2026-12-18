import { describe, expect, it } from "vitest";
import { assertNoKeyMaterial } from "../testing/assertNoKeyMaterial";
import { runWalletCoreSuite } from "../testing/interfaceSuite";
import { createAppStore } from "../state/appStore";
import type { WalletCore } from "../wallet-core";
import { ManualClock } from "./clock";
import { fixtures, MockCore, MOCK_INVITE_CASES, MOCK_LOGIN_CASES, type MockCoreOptions } from "./index";

const links = {
  invites: Object.fromEntries(MOCK_INVITE_CASES.map((c) => [c, `mock://invite/${c}`])),
  logins: Object.fromEntries(MOCK_LOGIN_CASES.map((c) => [c, `mock://login/${c}`])),
};

let clock = new ManualClock();
const make = (opts: MockCoreOptions): MockCore => {
  clock = new ManualClock();
  return new MockCore({ latencyMs: 0, clock, ...opts });
};

runWalletCoreSuite("MockCore", ({ scenario }) => make({ scenario }), { links, advance: (ms) => clock.advance(ms) });

describe("MockCore scenarios", () => {
  it("new-person has no cards and no backup yet", async () => {
    const c = make({ scenario: "new-person" });
    expect(await c.getStartupState()).toEqual({ wallet: "none" });
    expect((await c.getBackupStatus()).passkeyBackup).toBe("none");
  });
  it("has-cards has four verified cards", async () => {
    const cards = await make({ scenario: "has-cards" }).listCards();
    expect(cards).toHaveLength(4);
    expect(cards.every((x) => x.status.kind === "verified")).toBe(true);
  });
  it("early-adopter has one card with no services: Nothing to open yet", async () => {
    const c = make({ scenario: "early-adopter" });
    const [card] = await c.listCards();
    expect(card?.hasServices).toBe(false);
    expect(card?.face.typeLabel).toBe("Early Adopter");
    expect((await c.listServices(card?.id ?? "")).status).toBe("none");
  });
  it("all-statuses covers every status kind", async () => {
    const kinds = new Set((await make({ scenario: "all-statuses" }).listCards()).map((x) => x.status.kind));
    expect([...kinds].sort()).toEqual(["checking", "could-not-check", "ended", "limited", "verified"]);
  });
  it("fixtures: history covers every kind", () => {
    const kinds = new Set(fixtures.buildHistoryOfEveryKind(0).map((h) => h.kind));
    expect([...kinds].sort()).toEqual(["concern", "ended", "endorsement", "given", "limited", "name-changed", "note"]);
  });
  it("recovery-alert cancel clears the alert for watchers", async () => {
    const c = make({ scenario: "recovery-alert" });
    const seen: boolean[] = [];
    c.watchBackupStatus((b) => seen.push(b.recoveryInProgress !== undefined));
    const id = (await c.getBackupStatus()).recoveryInProgress?.id ?? "";
    await c.cancelRecovery(id);
    expect(seen).toEqual([true, false]);
  });
});

describe("MockCore recovery on the injected clock", () => {
  it("none: waiting 72 h ahead, too-early, then recovered after readyAt", async () => {
    const c = make({ scenario: "new-person" });
    const start = clock.now();
    const r = await c.beginRecovery("none");
    if (r.status !== "waiting") throw new Error("expected waiting");
    expect(Date.parse(r.readyAt) - start).toBe(72 * 3_600_000);
    expect((await c.getStartupState()).wallet).toBe("recovering");
    const states: string[] = [];
    c.watchRecovery((s) => states.push(s.kind));
    expect((await c.finishRecovery()).status).toBe("too-early");
    await clock.advance(72 * 3_600_000 - 1000);
    expect((await c.finishRecovery()).status).toBe("too-early");
    await clock.advance(1000);
    expect(states).toEqual(["waiting", "ready"]);
    const done = await c.finishRecovery();
    expect(done.status === "recovered" && done.cards.length).toBe(4);
    expect(await c.listCards()).toHaveLength(4);
    expect((await c.getStartupState()).wallet).toBe("ready");
  });
  it("confirm-card-loss: asks first, and recovers only once the holder agrees", async () => {
    const c = make({ scenario: "new-person", failures: { finishRecovery: "confirm-card-loss" } });
    expect((await c.beginRecovery("none")).status).toBe("waiting");
    await clock.advance(72 * 3_600_000);
    expect(await c.finishRecovery()).toEqual({ status: "confirm-card-loss" });
    expect((await c.getStartupState()).wallet).toBe("recovering");
    const done = await c.finishRecovery({ acceptLossOfCardsSinceBackup: true });
    expect(done.status === "recovered" && done.cardsSinceBackup).toBe("lost");
    expect((await c.getStartupState()).wallet).toBe("ready");
  });
  it("cancelling your own waiting recovery ends it", async () => {
    const c = make({ scenario: "recovery-waiting" });
    expect((await c.cancelRecovery("recovery-own-1")).status).toBe("cancelled");
    expect((await c.finishRecovery()).status).toBe("cancelled");
  });
});

describe("MockCore links and failures", () => {
  it("an accept that stops after setup is unfinished at startup, and resuming adds the card", async () => {
    const c = make({ scenario: "new-person", failures: { acceptInvite: "unfinished" } });
    const r = await c.reviewInvite("mock://invite/ok");
    if (r.status !== "ok") throw new Error("x");
    expect(await c.acceptInvite(r.invite.id, { displayName: "Lena Ortiz" })).toEqual({ status: "failed", retryable: true, cause: "service" });
    expect(await c.getStartupState()).toMatchObject({ wallet: "unfinished" });
    const steps: string[] = [];
    const resumed = await c.resumeAcceptInvite((p) => steps.push(p.step));
    expect(resumed.status).toBe("ok");
    expect(steps).toEqual(["creating-card", "checking-with-community", "done"]);
    expect(await c.getStartupState()).toEqual({ wallet: "ready", cardCount: 1 });
    expect(await c.resumeAcceptInvite()).toEqual({ status: "nothing-to-resume" });
  });
  it("the same invite again while its accept is unfinished resumes it (like SdkCore), with the name given now", async () => {
    const c = make({ scenario: "new-person", failures: { acceptInvite: "unfinished" } });
    const r = await c.reviewInvite("mock://invite/ok");
    if (r.status !== "ok") throw new Error("x");
    expect((await c.acceptInvite(r.invite.id, { displayName: "Lena Ortiz" })).status).toBe("failed");
    const steps: string[] = [];
    const again = await c.acceptInvite(r.invite.id, { displayName: "Lena O." }, (p) => steps.push(p.step));
    if (again.status !== "ok") throw new Error(again.status);
    expect(again.card.face.holderName).toBe("Lena O.");
    expect(steps).toEqual(["creating-card", "checking-with-community", "done"]);
    expect(await c.getStartupState()).toEqual({ wallet: "ready", cardCount: 1 });
    expect(await c.resumeAcceptInvite()).toEqual({ status: "nothing-to-resume" });
  });
  it("completeBackup: saved when nothing is missing; no backup to complete fails", async () => {
    const c = make({ scenario: "has-cards" });
    expect(await c.completeBackup()).toEqual({ status: "saved" });
    expect(await make({ scenario: "new-person" }).completeBackup()).toEqual({ status: "failed", retryable: false });
  });

  it("slow stalls on creating-card until the clock moves", async () => {
    const c = make({ scenario: "new-person" });
    const r = await c.reviewInvite("mock://invite/slow");
    if (r.status !== "ok") throw new Error("x");
    let done = false;
    const seen: string[] = [];
    void c.acceptInvite(r.invite.id, { displayName: "Lena Ortiz" }, (p) => seen.push(`${p.step}${p.stalled ? "!" : ""}`)).then(() => (done = true));
    await clock.advance(5999);
    expect(seen).toEqual(["setting-up", "creating-card"]);
    await clock.advance(1);
    expect(seen.at(-1)).toBe("creating-card!");
    await clock.advance(5999);
    expect(done).toBe(false);
    await clock.advance(1);
    expect(done).toBe(true);
  });
  it("existing wallet skips setting-up; failure toggles resolve", async () => {
    const c = make({ scenario: "has-cards", failures: { services: "could-not-load", acceptInvite: "network" } });
    const card = (await c.listCards())[0];
    expect(await c.listServices(card?.id ?? "")).toEqual({ status: "could-not-load" });
    const r = await c.reviewInvite("mock://invite/ok-existing");
    if (r.status !== "ok") throw new Error("x");
    const res = await c.acceptInvite(r.invite.id, { displayName: "Lena Ortiz" });
    expect(res).toEqual({ status: "failed", retryable: true, cause: "network" });
  });
  it("unknown ids are programming errors; unknown links are expected outcomes", async () => {
    const c = make({ scenario: "has-cards" });
    await expect(c.acceptInvite("nope", { displayName: "x" })).rejects.toThrow();
    expect((await c.reviewInvite("https://example.com")).status).toBe("could-not-verify");
    expect((await c.openLoginRequest({ url: "mock://login/dropped" })).status).toBe("dropped");
  });
  it("a remembered card becomes the default next time", async () => {
    const c = make({ scenario: "has-cards" });
    const o = await c.openLoginRequest({ url: "mock://login/ok-two-cards" });
    if (o.status !== "ok") throw new Error("x");
    const second = o.request.cards[1]?.id ?? "";
    await c.approveLogin(o.request.id, { cardId: second, rememberCard: true });
    const again = await c.openLoginRequest({ url: "mock://login/ok-two-cards" });
    expect(again.status === "ok" && again.request.defaultCardId === second && again.request.choiceRemembered).toBe(true);
  });
  it("no recovery or fixture data has key-like content", async () => {
    for (const s of ["new-person", "has-cards", "early-adopter", "recovery-waiting", "recovery-alert", "all-statuses"] as const) {
      const c = make({ scenario: s });
      assertNoKeyMaterial(await c.listCards());
      assertNoKeyMaterial(await c.getBackupStatus());
    }
    assertNoKeyMaterial(fixtures.buildHistoryOfEveryKind(0));
  });
});

describe("appStore on MockCore", () => {
  it("wires startup, cards, backup and recovery; follows changes; stop unsubscribes", async () => {
    const c = make({ scenario: "new-person" });
    const store = createAppStore(c);
    expect(store.getState().loading.cards).toBe(true);
    await store.start();
    expect(store.getState().startup).toEqual({ wallet: "none" });
    expect(store.getState().loading).toEqual({ startup: false, cards: false, backup: false, recovery: false });
    const r = await c.reviewInvite("mock://invite/ok");
    if (r.status !== "ok") throw new Error("x");
    await c.acceptInvite(r.invite.id, { displayName: "Lena Ortiz" });
    await Promise.resolve();
    await clock.advance(2000);
    expect(store.getState().cards).toHaveLength(1);
    expect(store.getState().cards[0]?.status.kind).toBe("verified");
    expect(store.getState().startup).toEqual({ wallet: "ready", cardCount: 1 });
    assertNoKeyMaterial(store.getState(), "appState");
    store.stop();
    const r2 = await c.reviewInvite("mock://invite/ok-existing");
    if (r2.status !== "ok") throw new Error("x");
    await c.acceptInvite(r2.invite.id, { displayName: "Lena Ortiz" });
    expect(store.getState().cards).toHaveLength(1);
  });
});

// Typed so a bad core compiles: used by the planted-leak test file too.
export type { WalletCore };
