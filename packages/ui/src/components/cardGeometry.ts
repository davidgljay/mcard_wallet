// Pure geometry for the card object (guide section 4). No react-native import, so Node tests can load it.
import { cardRadius, tokens } from "../theme/tokens.generated";

export type CardGeometry = {
  width: number;
  height: number;
  radius: number;
  /** Diameter of the white logo circle (10% of the width). */
  logo: number;
  /** Text and chip inset (4% of the width). */
  inset: number;
};

export function cardGeometry(width: number): CardGeometry {
  return {
    width,
    height: width / tokens.size.cardAspect,
    radius: cardRadius(width),
    logo: width * tokens.card.logoRatio,
    inset: width * tokens.card.insetRatio,
  };
}

/** The full-size card the guide draws (the preview's large width); titles are h3 at this width and above. */
export const REFERENCE_CARD_WIDTH = 284;

/**
 * Card name size: the h3 size at the reference width, scaled down in proportion for narrower cards,
 * never below the `small` size (15 px) so the name stays legible.
 */
export function cardTitleSize(width: number): number {
  const full = tokens.type.h3.size;
  const floor = tokens.type.small.size;
  const scaled = Math.round((full * width) / REFERENCE_CARD_WIDTH);
  return Math.max(floor, Math.min(full, scaled));
}

/** Parses a CSS `cubic-bezier(a, b, c, d)` string (the motion token) into its four numbers. */
export function parseCubicBezier(value: string): [number, number, number, number] {
  const m = /^cubic-bezier\(\s*([\d.-]+)\s*,\s*([\d.-]+)\s*,\s*([\d.-]+)\s*,\s*([\d.-]+)\s*\)$/.exec(value.trim());
  if (!m) throw new Error(`Not a cubic-bezier value: ${value}`);
  return [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
}

/** CSS linear-gradient for the image-face fade, built only from the cardFade token. */
export function fadeGradient(): string {
  const { r, g, b } = hexToRgb(tokens.cardFade.base);
  const stops = tokens.cardFade.stops.map(([pos, alpha]) => `rgba(${r},${g},${b},${alpha}) ${Math.round(pos * 100)}%`);
  return `linear-gradient(to bottom, ${stops.join(", ")})`;
}

export function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) throw new Error(`Not a 6-digit hex colour: ${hex}`);
  return { r: parseInt(m[1]!, 16), g: parseInt(m[2]!, 16), b: parseInt(m[3]!, 16) };
}

/**
 * Height of a card's top text block (inset + logo or name and type line, whichever is taller) plus a small gap.
 * The My Cards stack uses it as the minimum strip, so every back card's name and type line stay fully visible
 * (David, 2026-12-06).
 */
export function cardTextStrip(width: number): number {
  const g = cardGeometry(width);
  const title = Math.round(cardTitleSize(width) * tokens.type.h3.line);
  const meta = Math.round(tokens.type.meta.size * tokens.type.meta.line);
  return Math.ceil(g.inset + Math.max(g.logo, title + meta) + tokens.space[2]);
}
