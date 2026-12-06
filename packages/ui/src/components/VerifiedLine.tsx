import { View } from "react-native";
import { useTheme } from "../theme/ThemeProvider";
import { Icon } from "./Icon";
import { Text } from "./Text";

/**
 * Guide section 5: check-circle, "Verified" in the verified colour, then " · " and the relationship in ink, all `small`.
 * The relationship depends on context, e.g. "Offered by Jo Alvarez, Volunteer lead", "Run by Maple Street Farm", "From Lena Ortiz, Mentor".
 */
export function VerifiedLine({ relationship }: { relationship: string }) {
  const { tokens } = useTheme();
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: tokens.space[1] }} accessible accessibilityLabel={`Verified. ${relationship}`}>
      <View style={{ height: tokens.type.small.size * tokens.type.small.line, justifyContent: "center" }}>
        <Icon name="CheckCircle" size="sm" tone="verified" />
      </View>
      <Text role="small" style={{ flex: 1 }}>
        <Text role="small" bold tone="verified">
          Verified
        </Text>
        {` · ${relationship}`}
      </Text>
    </View>
  );
}

/**
 * A name someone chose for themselves. It never gets the Verified mark or colour (guide section 5):
 * ink for the name, then the source of the name in meta / muted.
 */
export function ChosenName({ name, by }: { name: string; by: "you" | "them" }) {
  if (by === "you") {
    return (
      <Text role="body">
        {name}
        <Text role="meta" tone="muted">{` (chosen by you)`}</Text>
      </Text>
    );
  }
  return (
    <View>
      <Text role="body">{name}</Text>
      <Text role="meta" tone="muted">
        Name chosen by them
      </Text>
    </View>
  );
}
