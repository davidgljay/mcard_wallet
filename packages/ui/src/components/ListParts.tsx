import type { ReactNode } from "react";
import { View } from "react-native";
import { useTheme } from "../theme/ThemeProvider";
import { Icon } from "./Icon";
import { Tap } from "./Tap";
import { Text } from "./Text";

/** A titled group. The title is a real heading (h2). */
export function Section({ title, children }: { title: string; children: ReactNode }) {
  const { tokens } = useTheme();
  return (
    <View style={{ gap: tokens.space[3] }}>
      <Text role="h2" accessibilityRole="header">
        {title}
      </Text>
      {children}
    </View>
  );
}

/** A settings-style row: label, optional value, and a caret when it opens something. Hairline below. */
export function Row({ label, value, onPress }: { label: string; value?: string; onPress?: () => void }) {
  const { color, tokens } = useTheme();
  const inner = (
    <>
      <Text role="body" style={{ flex: 1 }}>
        {label}
      </Text>
      {value ? (
        <Text role="body" tone="muted">
          {value}
        </Text>
      ) : null}
      {onPress ? <Icon name="CaretRight" size="sm" tone="muted" /> : null}
    </>
  );
  const style = {
    flexDirection: "row",
    alignItems: "center",
    gap: tokens.space[3],
    minHeight: tokens.size.target,
    paddingVertical: tokens.space[3],
    borderBottomWidth: tokens.border.hairline,
    borderBottomColor: color.line,
  } as const;
  if (!onPress) return <View style={style}>{inner}</View>;
  return (
    <Tap accessibilityRole="button" accessibilityLabel={value ? `${label}, ${value}` : label} onPress={onPress} style={({ pressed }) => [style, { opacity: pressed ? tokens.state.pressedOpacity : 1 }]}>
      {inner}
    </Tap>
  );
}

/** One line of a card's History: the date, what changed, and optional detail. */
export function HistoryItem({ date, title, detail }: { date: string; title: string; detail?: string }) {
  const { color, tokens } = useTheme();
  return (
    <View
      accessible
      accessibilityLabel={[date, title, detail].filter(Boolean).join(". ")}
      style={{
        flexDirection: "row",
        gap: tokens.space[4],
        paddingVertical: tokens.space[4],
        borderBottomWidth: tokens.border.hairline,
        borderBottomColor: color.line,
      }}
    >
      <Text role="meta" tone="muted" style={{ width: tokens.size.target + tokens.space[2] }}>
        {date}
      </Text>
      <View style={{ flex: 1 }}>
        <Text role="body">{title}</Text>
        {detail ? (
          <Text role="small" tone="muted">
            {detail}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

export type TrustStep = { id: string; title: string; detail: string; onPress?: () => void; trusted?: boolean };

/** A vertical sequence of linked steps, "How we know this card is real". Trusted steps carry the check-circle. */
export function TrustSteps({ steps }: { steps: TrustStep[] }) {
  const { color, tokens } = useTheme();
  const rail = tokens.size.iconSm;
  return (
    <View accessibilityRole="list">
      {steps.map((step, i) => {
        const last = i === steps.length - 1;
        const text = (
          <>
            <Text role="body" tone={step.onPress ? "link" : "ink"} underline={!!step.onPress}>
              {step.title}
            </Text>
            <Text role="small" tone="muted">
              {step.detail}
            </Text>
          </>
        );
        return (
          <View key={step.id} style={{ flexDirection: "row", gap: tokens.space[4] }}>
            <View style={{ alignItems: "center", width: rail }}>
              <View style={{ height: tokens.type.body.size * tokens.type.body.line, justifyContent: "center" }}>
                {step.trusted ? (
                  <Icon name="CheckCircle" size="sm" tone="verified" />
                ) : (
                  <View style={{ width: rail, height: rail, borderRadius: rail / 2, borderWidth: tokens.border.hairline, borderColor: color.muted }} />
                )}
              </View>
              {last ? null : <View style={{ flex: 1, width: tokens.border.hairline, backgroundColor: color.muted, marginVertical: tokens.space[1] }} />}
            </View>
            {step.onPress ? (
              <Tap accessibilityRole="link" onPress={step.onPress} style={{ flex: 1, paddingBottom: tokens.space[5], justifyContent: "flex-start" }}>
                {text}
              </Tap>
            ) : (
              <View style={{ flex: 1, paddingBottom: tokens.space[5] }}>{text}</View>
            )}
          </View>
        );
      })}
    </View>
  );
}
