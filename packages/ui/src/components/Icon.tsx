import type { ComponentType } from "react";
// Deep imports keep the bundle to the icons we use: the package index pulls in all 1,500+ icons.
import { CheckCircle } from "phosphor-react-native/src/icons/CheckCircle";
import { Check } from "phosphor-react-native/src/icons/Check";
import { Clock } from "phosphor-react-native/src/icons/Clock";
import { WarningCircle } from "phosphor-react-native/src/icons/WarningCircle";
import { CaretLeft } from "phosphor-react-native/src/icons/CaretLeft";
import { CaretRight } from "phosphor-react-native/src/icons/CaretRight";
import { Plus } from "phosphor-react-native/src/icons/Plus";
import { Leaf } from "phosphor-react-native/src/icons/Leaf";
import { Calendar } from "phosphor-react-native/src/icons/Calendar";
import { Basket } from "phosphor-react-native/src/icons/Basket";
import { Wrench } from "phosphor-react-native/src/icons/Wrench";
import { Tray } from "phosphor-react-native/src/icons/Tray";
import { Gear } from "phosphor-react-native/src/icons/Gear";
import { User } from "phosphor-react-native/src/icons/User";
import { IdentificationCard } from "phosphor-react-native/src/icons/IdentificationCard";
import { useTheme, type Theme } from "../theme/ThemeProvider";

type PhosphorIcon = ComponentType<{ size?: number; color?: string; weight?: "regular"; accessible?: boolean }>;

/** The one icon family (guide section 6): Phosphor Regular. Add names here as screens need them. */
const ICONS = {
  CheckCircle,
  Check,
  Clock,
  WarningCircle,
  CaretLeft,
  CaretRight,
  Plus,
  Leaf,
  Calendar,
  Basket,
  Wrench,
  Tray,
  Gear,
  User,
  IdentificationCard,
} satisfies Record<string, PhosphorIcon>;

export type IconName = keyof typeof ICONS;

export type IconProps = {
  name: IconName;
  /** "sm" is the 18 px size that sits inline with text; default is 24 px. A number overrides both. */
  size?: "sm" | number;
  /** Colour role from the theme (stands in for currentColor). Default "ink". */
  tone?: keyof Theme["color"];
  /** Give the icon a spoken name. Without one the icon is decorative and hidden from assistive tech. */
  label?: string;
};

export function Icon({ name, size, tone = "ink", label }: IconProps) {
  const { color, tokens } = useTheme();
  const px = size === "sm" ? tokens.size.iconSm : (size ?? tokens.size.icon);
  const Glyph = ICONS[name];
  const decorative = label === undefined;
  return (
    <Glyph
      size={px}
      color={color[tone]}
      weight="regular"
      // Decorative icons are hidden from VoiceOver / TalkBack / the web accessibility tree.
      {...(decorative
        ? ({ accessibilityElementsHidden: true, importantForAccessibility: "no-hide-descendants", "aria-hidden": true } as object)
        : ({ accessible: true, accessibilityLabel: label, accessibilityRole: "image" } as object))}
    />
  );
}
