import type { ReactNode } from "react";
import { Text as RNText, type StyleProp, type TextProps as RNTextProps, type TextStyle } from "react-native";
import type { TypeRole } from "../theme";
import { useTheme, type Theme } from "../theme/ThemeProvider";

export type TextTone = keyof Theme["color"];

export type TextProps = Omit<RNTextProps, "role" | "style" | "children"> & {
  /** Type scale role (guide section 2). Default "body". */
  role?: TypeRole;
  /** Colour role from the theme. Default "ink", the only colour for prose. */
  tone?: TextTone;
  /** Swap to the bold face. Never sets fontWeight: the faces are separate families. */
  bold?: boolean;
  /** Use the mono face (identifiers and short codes only). */
  mono?: boolean;
  underline?: boolean;
  style?: StyleProp<TextStyle>;
  children?: ReactNode;
};

export function Text({ role = "body", tone = "ink", bold, mono, underline, style, children, ...rest }: TextProps) {
  const { color, textStyle, fonts } = useTheme();
  const base = textStyle(role);
  return (
    <RNText
      {...rest}
      style={[
        base,
        { color: color[tone] },
        bold ? { fontFamily: fonts.bold } : null,
        mono ? { fontFamily: fonts.mono } : null,
        underline ? { textDecorationLine: "underline" } : null,
        style,
      ]}
    >
      {children}
    </RNText>
  );
}
