import type { ReactNode } from "react";
import { View } from "react-native";
import { useTheme } from "../theme/ThemeProvider";
import { Icon, type IconName } from "./Icon";
import { Text } from "./Text";

export type NoticeKind = "stale" | "ended" | "error" | "info";

export type NoticeProps = {
  kind: NoticeKind;
  /** Bold first line. */
  title?: string;
  /** Body text. For errors this is the "what to do next" line. */
  children?: ReactNode;
  /** Ended only: the one word coloured `revoked`, such as "Ended" or "Revoked". The rest stays ink. */
  statusWord?: string;
};

const ICON: Record<NoticeKind, IconName | null> = { stale: "Clock", ended: null, error: "WarningCircle", info: null };

/** Guide section 5. Stale/slow/checking: warn colours + clock. Ended and failed invites: surface + hairline, text in ink. Errors: err text + next step. */
export function Notice({ kind, title, children, statusWord }: NoticeProps) {
  const { color, tokens } = useTheme();
  const stale = kind === "stale";
  const bg = stale ? color.warnBg : color.surface;
  const tone = stale ? "warnInk" : kind === "error" ? "err" : "ink";
  const icon = ICON[kind];

  return (
    <View
      accessibilityRole={kind === "error" ? "alert" : undefined}
      accessibilityLiveRegion={kind === "stale" ? "polite" : undefined}
      style={{
        flexDirection: "row",
        gap: tokens.space[3],
        padding: tokens.space[4],
        backgroundColor: bg,
        borderRadius: tokens.radius.panel,
        // Warn notices are filled, so they need no border; the others are surface-on-ground and get the hairline.
        borderWidth: stale ? 0 : tokens.border.hairline,
        borderColor: color.line,
      }}
    >
      {icon ? (
        <View style={{ height: tokens.type.small.size * tokens.type.small.line, justifyContent: "center" }}>
          <Icon name={icon} size="sm" tone={tone} />
        </View>
      ) : null}
      <View style={{ flex: 1, gap: tokens.space[1] }}>
        {statusWord ? (
          <Text role="small" bold tone="revoked">
            {statusWord}
          </Text>
        ) : null}
        {title ? (
          <Text role="small" bold tone={tone}>
            {title}
          </Text>
        ) : null}
        {children ? (
          <Text role="small" tone={tone}>
            {children}
          </Text>
        ) : null}
      </View>
    </View>
  );
}
