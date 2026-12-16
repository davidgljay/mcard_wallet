import { describe, expect, it } from "vitest";
import type {
  AcceptInviteResult,
  ApproveLoginResult,
  CardStatus,
  FinishRecoveryResult,
  InviteReviewResult,
  OpenLoginResult,
  StartupState,
  WalletCore,
} from "./index";

const card = {
  id: "0xcard",
  face: { communityName: "Maple Street Farm", typeLabel: "Member", finePrint: [] },
  status: { kind: "checking" },
  hasServices: false,
} as const;

/** A stub with every member. It compiles only while the object satisfies the interface. */
const stub: WalletCore = {
  kind: "mock",
  getStartupState: async () => ({ wallet: "none" }),
  listCards: async () => [card],
  watchCards: (listener) => {
    listener([card]);
    return () => undefined;
  },
  getCard: async () => card,
  listServices: async () => ({ status: "none" }),
  getCardInfo: async () => undefined,
  recheckCard: async () => undefined,
  getOthersCard: async () => undefined,
  listNames: async () => [],
  addName: async () => ({ status: "ok" }),
  setCardName: async () => ({ status: "ok" }),
  reviewInvite: async () => ({ status: "could-not-verify" }),
  acceptInvite: async () => ({ status: "passkey-cancelled" }),
  setNotificationPreference: async () => undefined,
  openLoginRequest: async () => ({ status: "dropped", code: "LOGIN_REQUEST_MALFORMED" }),
  startServiceLogin: async () => ({ status: "unavailable" }),
  approveLogin: async () => ({ status: "passkey-cancelled" }),
  declineLogin: async () => undefined,
  getBackupStatus: async () => ({
    passkeyBackup: "none",
    keyProtection: "software",
    storage: "unknown",
    securityKey: "not-added",
    paperBackup: "unavailable",
    alerts: { email: null, text: null, trustedContact: null },
  }),
  watchBackupStatus: () => () => undefined,
  completeBackup: async () => ({ status: "saved" }),
  resumeAcceptInvite: async () => ({ status: "nothing-to-resume" }),
  addSecurityKeyBackup: async () => ({ status: "cancelled" }),
  addPaperBackup: async () => ({ status: "cancelled" }),
  setAlertContact: async () => ({ status: "ok" }),
  cancelRecovery: async () => ({ status: "already-finished" }),
  dismissRecoveryAlert: async () => undefined,
  beginRecovery: async () => ({ status: "no-backup-found" }),
  watchRecovery: () => () => undefined,
  finishRecovery: async () => ({ status: "cancelled" }),
  submitBugReport: async () => ({ status: "sent" }),
};

/** Exhaustiveness helpers: adding a union member without handling it breaks the build. */
function never(x: never): never {
  throw new Error(`unhandled ${JSON.stringify(x)}`);
}

function inviteScreen(r: InviteReviewResult): "J1" | "J2" | "J3" | "retry" {
  switch (r.status) {
    case "ok": return "J1";
    case "could-not-verify": return "J2";
    case "expired":
    case "full": return "J3";
    case "unavailable": return "retry";
    default: return never(r);
  }
}

function acceptScreen(r: AcceptInviteResult): string {
  switch (r.status) {
    case "ok": return "J5";
    case "could-not-verify": return "J2";
    case "expired":
    case "full": return "J3";
    case "passkey-cancelled":
    case "passkey-unsupported":
    case "failed": return "J4";
    default: return never(r);
  }
}

function startupScreen(s: StartupState): string {
  switch (s.wallet) {
    case "none": return "C0";
    case "ready": return "C1";
    case "recovering": return "S2X";
    case "unfinished": return "J4S";
    default: return never(s);
  }
}

function finishRecoveryNext(r: FinishRecoveryResult): string {
  switch (r.status) {
    case "recovered": return "C1";
    case "confirm-card-loss": return "S2X-confirm";
    case "too-early":
    case "no-recovery":
    case "cancelled":
    case "failed": return "S2X";
    default: return never(r);
  }
}

function loginScreen(r: OpenLoginResult): "L1" | "L3" | "none" {
  switch (r.status) {
    case "ok": return "L1";
    case "no-matching-card": return "L3";
    case "dropped":
    case "unavailable": return "none";
    default: return never(r);
  }
}

function approveNext(r: ApproveLoginResult): "L4" | "L1" {
  switch (r.status) {
    case "ok": return "L4";
    case "passkey-cancelled":
    case "expired":
    case "failed": return "L1";
    default: return never(r);
  }
}

function showsVerified(s: CardStatus): boolean {
  return s.kind === "verified";
}

describe("WalletCore", () => {
  it("is satisfied by a plain stub", async () => {
    const core = stub;
    expect(core.kind).toBe("mock");
    expect(await core.listCards()).toHaveLength(1);
  });

  it("maps every invite, accept, login and approve outcome to a screen", async () => {
    expect(inviteScreen(await stub.reviewInvite("https://x"))).toBe("J2");
    expect(acceptScreen(await stub.acceptInvite("i", { displayName: "Lena" }))).toBe("J4");
    expect(loginScreen(await stub.openLoginRequest({ url: "https://x" }))).toBe("none");
    expect(approveNext(await stub.approveLogin("r", { cardId: "c" }))).toBe("L1");
    expect(startupScreen(await stub.getStartupState())).toBe("C0");
    expect(finishRecoveryNext(await stub.finishRecovery())).toBe("S2X");
    expect(finishRecoveryNext({ status: "confirm-card-loss" })).toBe("S2X-confirm");
    expect(startupScreen({ wallet: "unfinished", communityName: "Maple Street Farm", typeLabel: "Member" })).toBe("J4S");
  });

  it("shows Verified only for a verified status", () => {
    expect(showsVerified({ kind: "checking" })).toBe(false);
    expect(showsVerified({ kind: "verified", checkedAt: "2026-12-05T00:00:00Z" })).toBe(true);
    expect(showsVerified({ kind: "could-not-check" })).toBe(false);
  });

  it("delivers the current cards to a new watcher and stops after unsubscribe", () => {
    const seen: number[] = [];
    const off = stub.watchCards((cards) => seen.push(cards.length));
    off();
    off();
    expect(seen).toEqual([1]);
  });
});
