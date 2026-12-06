import type { ReactNode } from "react";
import { ScrollView, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTheme } from "../theme/ThemeProvider";
import { BackgroundStamps } from "./BackgroundStamps";
import type { StampSpec } from "./stampSpec";
import { Text } from "./Text";

export type ScreenLayoutProps = {
  /** The screen title, rendered as the h1. */
  title?: string;
  children?: ReactNode;
  /** Actions. `default`: follow the content. `flow`: pinned to the bottom (primary button, optional link beneath). */
  footer?: ReactNode;
  variant?: "default" | "flow";
  /** The header (back, corner icons), drawn above the content column and not scrolled. */
  header?: ReactNode;
  /** Background stamps (Accept card, My Cards, Card details, Settings only). */
  stamps?: readonly StampSpec[];
};

/** Guide section 5b: page margin, content up to maxContent centred, sections `sectionGap` apart, flow footers pinned with safe-area padding. */
export function ScreenLayout({ title, children, footer, variant = "default", stamps, header }: ScreenLayoutProps) {
  const { color, tokens } = useTheme();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  // The content column: centred, at most maxContent wide, inside the page margins.
  const columnWidth = Math.min(width - 2 * tokens.layout.pageMargin, tokens.layout.maxContent);
  const contentLeft = (width - columnWidth) / 2;
  const flow = variant === "flow";
  const column = { width: "100%", maxWidth: tokens.layout.maxContent, alignSelf: "center" } as const;

  return (
    <View style={{ flex: 1, backgroundColor: color.bg }}>
      {stamps && stamps.length > 0 ? <BackgroundStamps stamps={stamps} width={width} height={height} contentLeft={contentLeft} contentRight={contentLeft + columnWidth} /> : null}
      {header ? (
        <View style={{ paddingTop: insets.top + tokens.space[2], paddingLeft: insets.left + tokens.layout.pageMargin, paddingRight: insets.right + tokens.layout.pageMargin }}>
          <View style={column}>{header}</View>
        </View>
      ) : null}
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{
          paddingTop: header ? tokens.space[2] : insets.top + tokens.layout.pageMargin,
          paddingBottom: (flow ? tokens.layout.sectionGap : insets.bottom + tokens.space[8]),
          paddingLeft: insets.left + tokens.layout.pageMargin,
          paddingRight: insets.right + tokens.layout.pageMargin,
        }}
      >
        <View style={[column, { gap: tokens.layout.sectionGap }]}>
          {title ? (
            <Text role="h1" accessibilityRole="header" aria-level={1}>
              {title}
            </Text>
          ) : null}
          {children}
          {!flow && footer ? <View style={{ gap: tokens.space[3], alignItems: "flex-start" }}>{footer}</View> : null}
        </View>
      </ScrollView>
      {flow && footer ? (
        <View
          style={{
            paddingTop: tokens.space[4],
            paddingBottom: insets.bottom + tokens.space[4],
            paddingLeft: insets.left + tokens.layout.pageMargin,
            paddingRight: insets.right + tokens.layout.pageMargin,
            borderTopWidth: tokens.border.hairline,
            borderTopColor: color.line,
            backgroundColor: color.bg,
          }}
        >
          <View style={[column, { gap: tokens.space[2], alignItems: "stretch" }]}>{footer}</View>
        </View>
      ) : null}
    </View>
  );
}
