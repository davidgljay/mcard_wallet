// Pure description of the background stamps (guide section 7). No react-native import.
export type StampSpec =
  | { kind: "member"; year: string; word: string }
  | { kind: "library"; label: string; date: string };

/** At most `max` stamps per screen (tokens.ephemera.maxStampsPerScreen). */
export function limitStamps(stamps: readonly StampSpec[], max: number): StampSpec[] {
  return stamps.slice(0, Math.max(0, max));
}

/** No celebratory or status words in a stamp (guide section 7): the stamp never carries information. */
export const FORBIDDEN_STAMP_WORDS = ["approved", "verified", "valid", "congratulations", "welcome", "success", "official", "certified"] as const;

export function stampWords(s: StampSpec): string[] {
  return s.kind === "member" ? ["MEMBER", s.year, s.word] : [s.label, "DATE DUE", s.date];
}

// ---- placement ------------------------------------------------------------------------------------------------------
// Guide section 7: stamps live in the margins and off the screen edge, never behind text. Phones are the exception
// (decided 2026-12-06): when the side margins can't hold a stamp, stamps run off the screen edge on a diagonal and may
// sit behind `ink` text, never behind `muted` text. Each phone screen with stamps is checked for that in its review.

/** Unrotated size of each stamp kind, in px (the SVG sizes). */
export const STAMP_SIZE = { member: { width: 190, height: 190 }, library: { width: 220, height: 110 } } as const;
/** Tilt in degrees: opposite directions, a few degrees each. */
export const STAMP_TILT = [9, -7] as const;
/** Clear space kept between a stamp's visible part and the content column. */
export const STAMP_CLEARANCE = 16;
/** A gutter showing less than this much stamp is not worth drawing: the stamp is omitted. */
export const STAMP_MIN_VISIBLE = 40;
/** Distance from the top (first stamp) or bottom (second stamp) of the screen, so the two sit on a diagonal. */
export const STAMP_EDGE_OFFSET = 72;
/** Phones: how much of the rotated stamp shows past the screen edge. */
export const STAMP_PHONE_VISIBLE = 0.45;

export type StampPlacement = {
  /** Which stamp (index into the input list). */
  index: number;
  /** Position of the unrotated box in screen coordinates; it may extend past the screen edge. */
  left: number;
  top: number;
  width: number;
  height: number;
  rotateDeg: number;
  /** Horizontal extent of the part that is actually on screen, measured on the rotated bounding box. */
  visibleLeft: number;
  visibleRight: number;
  /** True only in the phone layout, where the stamp may sit behind ink text (never muted text). */
  behindText: boolean;
};

function rotatedBox(w: number, h: number, deg: number) {
  const r = (Math.abs(deg) * Math.PI) / 180;
  return { w: w * Math.cos(r) + h * Math.sin(r), h: w * Math.sin(r) + h * Math.cos(r) };
}

/**
 * Where each stamp goes. The first stamp uses the right-hand gutter (outside the content column) and the second the left,
 * one near the top and one near the bottom. A gutter that fits the whole stamp shows it whole (the first one running a
 * little off the screen edge); a narrower gutter shows only the part that fits beside the content, pushed off the edge;
 * a gutter with less than STAMP_MIN_VISIBLE of room means a phone: the stamp shows STAMP_PHONE_VISIBLE of itself past the
 * screen edge and is marked `behindText`. Otherwise the visible part never intersects [contentLeft, contentRight].
 */
export function stampPlacement(
  screenWidth: number,
  screenHeight: number,
  contentLeft: number,
  contentRight: number,
  kinds: readonly ("member" | "library")[] = ["member", "library"],
  max: number = 2,
): StampPlacement[] {
  const out: StampPlacement[] = [];
  kinds.slice(0, Math.max(0, max)).forEach((kind, index) => {
    const { width, height } = STAMP_SIZE[kind];
    const deg = STAMP_TILT[index % STAMP_TILT.length]!;
    const box = rotatedBox(width, height, deg);
    const right = index % 2 === 0;
    const gutter = right ? screenWidth - contentRight : contentLeft;
    const room = gutter - STAMP_CLEARANCE; // how much of the stamp may show
    const phone = room < STAMP_MIN_VISIBLE;

    // How much of the rotated box to show: all of it if it fits with the clearance, else just what fits.
    // The first stamp also runs off the edge a little (a quarter of it) even when it would fit whole.
    const wanted = phone ? box.w * STAMP_PHONE_VISIBLE : right && room >= box.w ? box.w * 0.75 : Math.min(box.w, room);
    // Rotated-box left edge, so the visible part is flush with the screen edge when partly off, or centred in the gutter when whole.
    let boxLeft: number;
    if (wanted >= box.w) boxLeft = (gutter - STAMP_CLEARANCE - box.w) / 2; // whole stamp, left gutter (the right one never shows whole)
    else boxLeft = right ? screenWidth - wanted : -(box.w - wanted);
    const boxTop = index % 2 === 0 ? STAMP_EDGE_OFFSET : screenHeight - box.h - STAMP_EDGE_OFFSET;
    const cx = boxLeft + box.w / 2;
    const cy = boxTop + box.h / 2;
    out.push({
      index,
      left: cx - width / 2,
      top: cy - height / 2,
      width,
      height,
      rotateDeg: deg,
      visibleLeft: Math.max(0, boxLeft),
      visibleRight: Math.min(screenWidth, boxLeft + box.w),
      behindText: phone,
    });
  });
  return out;
}
