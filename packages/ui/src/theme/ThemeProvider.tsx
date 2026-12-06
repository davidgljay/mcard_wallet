import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { useColorScheme } from "react-native";
import { fonts, textStyle, tokens, type Mode } from "./index";

export type ModePreference = "system" | "light" | "dark";

export type Theme = {
  /** The mode in effect: the system scheme, unless a preference forces light or dark. */
  mode: Mode;
  /** The current preference ("system" follows the OS). */
  preference: ModePreference;
  color: (typeof tokens.color)[Mode];
  tokens: typeof tokens;
  textStyle: typeof textStyle;
  fonts: typeof fonts;
  /** Force light or dark, or go back to following the system. */
  setOverride: (preference: ModePreference) => void;
};

const ThemeContext = createContext<Theme | null>(null);

export function ThemeProvider({ mode = "system", children }: { mode?: ModePreference; children: ReactNode }) {
  // useColorScheme follows the OS on native and prefers-color-scheme on web (react-native-web).
  const system = useColorScheme();
  const [chosen, setChosen] = useState<ModePreference | null>(null);
  const preference = chosen ?? mode;
  const resolved: Mode = preference === "system" ? (system === "dark" ? "dark" : "light") : preference;

  const value = useMemo<Theme>(
    () => ({
      mode: resolved,
      preference,
      color: tokens.color[resolved],
      tokens,
      textStyle,
      fonts,
      setOverride: setChosen,
    }),
    [resolved, preference],
  );
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): Theme {
  const theme = useContext(ThemeContext);
  if (!theme) throw new Error("useTheme must be used inside <ThemeProvider>");
  return theme;
}
