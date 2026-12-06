import { View } from "react-native";
import { useTheme } from "../theme/ThemeProvider";
import { Icon } from "./Icon";
import { Tap } from "./Tap";
import { Text } from "./Text";

export type HeaderProps = {
  /** Show the back control. The shell decides what back does (ui never imports the router). */
  onBack?: () => void;
  /** Short label beside the caret, e.g. "My Cards". Also spoken: "Back to My Cards". */
  backLabel?: string;
  /** Small screen title. The h1 lives in ScreenLayout, so this is hidden by default. */
  title?: string;
  /** Settings icon (top corner). Shown when given. */
  onSettings?: () => void;
  /** Messages icon: built but hidden until v1.1. Needs both the flag and the callback. */
  showMessages?: boolean;
  onMessages?: () => void;
};

/**
 * Brief 03 D8 / D12: no tab bar and no sidebar. Back on the left, two small corner icons on the right
 * (Settings now, Messages from v1.1). Every control is a Tap: 44 px target and a visible focus ring.
 * ScreenLayout places it above the content column, so on wide screens it lines up with the content.
 */
export function Header({ onBack, backLabel, title, onSettings, showMessages, onMessages }: HeaderProps) {
  const { tokens } = useTheme();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", minHeight: tokens.size.target, gap: tokens.space[3] }}>
      <View style={{ flex: 1, flexDirection: "row", alignItems: "center" }}>
        {onBack ? (
          <Tap
            accessibilityRole="button"
            accessibilityLabel={backLabel ? `Back to ${backLabel}` : "Back"}
            onPress={onBack}
            style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: tokens.space[1], opacity: pressed ? tokens.state.pressedOpacity : 1 })}
          >
            <Icon name="CaretLeft" tone="ink" />
            {backLabel ? <Text role="small">{backLabel}</Text> : null}
          </Tap>
        ) : null}
        {title ? (
          <Text role="small" bold numberOfLines={1} style={{ marginLeft: onBack ? tokens.space[3] : 0 }}>
            {title}
          </Text>
        ) : null}
      </View>
      {showMessages && onMessages ? (
        <Tap
          accessibilityRole="button"
          accessibilityLabel="Messages"
          onPress={onMessages}
          style={({ pressed }) => ({ alignItems: "center", justifyContent: "center", opacity: pressed ? tokens.state.pressedOpacity : 1 })}
        >
          <Icon name="Tray" tone="ink" />
        </Tap>
      ) : null}
      {onSettings ? (
        <Tap
          accessibilityRole="button"
          accessibilityLabel="Settings"
          onPress={onSettings}
          style={({ pressed }) => ({ alignItems: "center", justifyContent: "center", opacity: pressed ? tokens.state.pressedOpacity : 1 })}
        >
          <Icon name="Gear" tone="ink" />
        </Tap>
      ) : null}
    </View>
  );
}
