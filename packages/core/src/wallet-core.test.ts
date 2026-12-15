import { describe, expect, it } from "vitest";
import type {
  AcceptInviteResult,
  ApproveLoginResult,
  CardStatus,
  InviteReviewResult,
  OpenLoginResult,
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
