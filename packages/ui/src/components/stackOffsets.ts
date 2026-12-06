// Pure layout for the My Cards stack (guide section 4). No react-native import.

export type StackLayout = {
  /** Top offset of each card, first card at 0. */
  offsets: number[];
  /** Total height of the stack: the last (front) card is shown in full. */
  height: number;
  /** The strip of each back card that stays visible. */
  strip: number;
};

/** Cards overlap from the top; each back card shows `peek` (a fraction of its height) before the next one covers it. */
export function stackOffsets(count: number, cardHeight: number, peek: number): StackLayout {
  const n = Math.max(0, Math.floor(count));
  const strip = cardHeight * peek;
  const offsets = Array.from({ length: n }, (_, i) => i * strip);
  const height = n === 0 ? 0 : (n - 1) * strip + cardHeight;
  return { offsets, height, strip };
}
