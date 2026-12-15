import type { CardStatus as CoreCardStatus } from "@mcard/core";
import { tokens } from "../theme/tokens.generated";
import type { CardStatus as FaceStatus } from "./CardFace";

/**
 * Core card status to the CardFace status. `limited` shows as Verified for now (a Limited notice on C2 comes with the
 * screens); `could-not-check` shows as Checking, never as Verified.
 */
export function cardFaceStatus(status: CoreCardStatus): FaceStatus {
  switch (status.kind) {
    case "checking":
    case "could-not-check":
      return "checking";
    case "verified":
    case "limited":
      return "verified";
    case "ended":
      return "ended";
  }
}

/** A granter colour name for a card, the same every time for the same id (FNV-1a over the id, modulo the colour count). */
export function granterForCard(id: string, granters: readonly { name: string }[] = tokens.granter): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return granters[h % granters.length]?.name ?? "Forest";
}
