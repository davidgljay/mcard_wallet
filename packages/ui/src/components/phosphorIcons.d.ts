// Type stand-in for `phosphor-react-native/src/icons/<Name>`, wired up through `paths` in the ui and app tsconfigs.
// Deep icon imports keep the bundle to the icons we use, but the package ships them as .tsx source that does not
// type-check under our compiler settings. Metro ignores `paths` and loads the real files. Add a name here when Icon.tsx imports one.
import type { ComponentType } from "react";

type Glyph = ComponentType<{ size?: number; color?: string; weight?: "regular"; accessible?: boolean }>;

export const CheckCircle: Glyph;
export const Check: Glyph;
export const Clock: Glyph;
export const WarningCircle: Glyph;
export const CaretLeft: Glyph;
export const CaretRight: Glyph;
export const Plus: Glyph;
export const Leaf: Glyph;
export const Calendar: Glyph;
export const Basket: Glyph;
export const Wrench: Glyph;
export const Tray: Glyph;
export const Gear: Glyph;
export const User: Glyph;
export const IdentificationCard: Glyph;
