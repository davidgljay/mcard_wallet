import { View } from "react-native";
import { useTheme } from "../theme/ThemeProvider";
import { Icon, type IconName } from "./Icon";
import { Text } from "./Text";

export type DisclosureItem = { id: string; icon: IconName; text: string };

/** Guide section 5b: plain rows, each an 18 px icon plus one line of text, hairline separators. No bullets, no cards. */
export function DisclosureList({ heading, items }: { heading?: string; items: DisclosureItem[] }) {
  const { color, tokens } = useTheme();
  const hairline = { borderTopWidth: tokens.border.hairline, borderTopColor: color.line } as const;
  return (
    <View>
      {heading ? (
        <Text role="body" bold style={{ marginBottom: tokens.space[2] }}>
          {heading}
        </Text>
      ) : null}
      <View accessibilityRole="list">
        {items.map((item, i) => (
          <View
            key={item.id}
            accessibilityRole="text"
            style={[
              { flexDirection: "row", alignItems: "center", gap: tokens.space[4], paddingVertical: tokens.space[4] },
              hairline,
              i === items.length - 1 ? { borderBottomWidth: tokens.border.hairline, borderBottomColor: color.line } : null,
            ]}
          >
            <Icon name={item.icon} size="sm" tone="ink" />
            <Text role="body" style={{ flex: 1 }}>
              {item.text}
            </Text>
          </View>
        ))}
      </View>
    </View>
  );
}
