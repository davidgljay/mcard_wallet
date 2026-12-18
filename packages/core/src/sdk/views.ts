/**
 * Mapping from SDK and verifier results to `WalletCore` view types. Pure functions; no I/O.
 *
 * Every string that reaches a view from a card, an offer, a policy or a site is untrusted: `displayText` strips
 * control characters and caps the length. Nothing here copies keys, addresses or hashes into a view.
 */
import type { CardVerificationResult } from "@membership-card-protocol/app-sdk";
import type { CardStatus, LoginWarning, TrustChainView, TrustStepView } from "../wallet-core";

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Untrusted text made safe to show: a string, control and direction characters removed, trimmed, capped. */
export function displayText(value: unknown, max = 80): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = value.replace(CONTROL, "").trim();
  if (clean === "") return undefined;
  return clean.length > max ? clean.slice(0, max) : clean;
}

/**
 * Community name and card type label for a card face.
 *
 * TODO(3.2): the protocol has no display-field convention yet (protocol-objects.md §2 lists no name or label field on
 * a policy). Until one is agreed, read the obvious candidates and fall back to neutral words. Nothing here is a
 * security decision: the face never carries the Verified mark by itself (`CardStatus` does).
 */
export function cardDisplay(policy: Record<string, unknown> | null, fields: Record<string, unknown> | null): { communityName: string; typeLabel: string } {
  const communityName = displayText(policy?.["community_name"]) ?? displayText(policy?.["name"]) ?? "Community";
  const typeLabel = displayText(fields?.["card_type"]) ?? displayText(policy?.["card_type"]) ?? displayText(policy?.["title"]) ?? "Card";
  return { communityName, typeLabel };
}

const isLimitedCode = (code: number | null | undefined): boolean => typeof code === "number" && code >= 700 && code < 800;

/**
 * A verification result as a card status. Verified only when every check came back positive: the chain reached a
 * trusted root, the card is known not revoked, it is currently valid, and the verifier reported no error. Anything
 * unknown is `could-not-check`, never Verified (G11).
 */
export function statusFromVerification(r: CardVerificationResult, checkedAt: string, lastCheckedAt?: string): CardStatus {
  const rev = r.revocation;
  if (rev.reason === "expired") return { kind: "ended", reason: "expired", since: rev.effective_date ?? checkedAt };
  if (rev.status === "revoked" || rev.status === "loud_revocation") {
    if (isLimitedCode(rev.code)) return { kind: "limited", checkedAt };
    return { kind: "ended", reason: "revoked", since: rev.effective_date ?? checkedAt };
  }
  const allGood = r.chain_reaches_trusted_root === true && rev.status === "not_revoked" && r.is_currently_valid === true && r.errors.length === 0;
  if (!allGood) return lastCheckedAt ? { kind: "could-not-check", lastCheckedAt } : { kind: "could-not-check" };
  if (r.log_updates.some((u) => isLimitedCode(u.update_code))) return { kind: "limited", checkedAt };
  return { kind: "verified", checkedAt };
}

/**
 * "How we know this card is real", from the verifier's chain (card first, root last). `refFor` turns an ancestor's
 * public key into an opaque `CardRef` (registered so C11 can open it).
 */
export function trustChainFromVerification(
  r: CardVerificationResult | undefined,
  holder: { typeLabel: string; grantedAt?: string },
  checkedAt: string,
  refFor: (pubkey: string) => string
): TrustChainView {
  const steps: TrustStepView[] = [{ kind: "holder", typeLabel: holder.typeLabel, ...(holder.grantedAt ? { grantedAt: holder.grantedAt } : {}) }];
  if (!r) return { steps, checkedAt, problem: "could-not-complete" };
  const chain = r.chain ?? [];
  for (const link of chain.slice(1)) {
    const content = link.card_content ?? {};
    const { typeLabel } = cardDisplay(null, content);
    // Self-chosen names are never on chain (SG-5), so an ancestor step is named by its card type.
    steps.push({ kind: "card", name: typeLabel, typeLabel, card: refFor(link.public_key) });
  }
  const status = statusFromVerification(r, checkedAt);
  if (r.chain_reaches_trusted_root === true) steps.push({ kind: "root" });
  const problem: TrustChainView["problem"] =
    status.kind === "ended" ? "revoked" : status.kind === "limited" ? "limited" : status.kind === "verified" ? undefined : "could-not-complete";
  return { steps, checkedAt, ...(problem ? { problem } : {}) };
}

/** card_login.md step 16 warnings, as the screen's enum. Unknown warnings are dropped (they never block). */
export function loginWarnings(warnings: readonly string[]): LoginWarning[] {
  const out = new Set<LoginWarning>();
  for (const w of warnings) {
    if (w === "LOGIN_WARN_SERVICE_NEGATIVE") out.add("service-has-concerns");
    else if (w === "LOGIN_WARN_DOMAIN_MONITORED") out.add("domain-monitored");
    else if (w === "LOGIN_WARN_SERVICE_ROTATED") out.add("service-key-changed");
  }
  return [...out];
}
