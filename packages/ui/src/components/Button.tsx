import { View } from "react-native";
import { useTheme } from "../theme/ThemeProvider";
import { Tap } from "./Tap";
import { Text } from "./Text";

export type ButtonKind = "primary" | "secondary" | "link";

export type ButtonProps = {
  label: string;
  onPress?: () => void;
  kind?: ButtonKind;
  disabled?: boolean;
  /** Fill the width of the parent (flow footers). */
  block?: boolean;
};

/** Guide section 5. One primary per screen; secondary has a hairline border; links are always underlined. */
export function Button({ label, onPress, kind = "primary", disabled, block }: ButtonProps) {
  const { color, tokens } = useTheme();
  const isLink = kind === "link";
  const textTone = kind === "primary" ? "onPrimary" : isLink ? "link" : "ink";

  return (
    <Tap
      accessibilityRole={isLink ? "link" : "button"}
      accessibilityLabel={label}
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        {
          alignItems: "center",
          justifyContent: "center",
          alignSelf: block ? "stretch" : undefined,
          paddingHorizontal: isLink ? tokens.space[2] : tokens.space[5],
          borderRadius: tokens.radius.control,
          backgroundColor: kind === "primary" ? color.primary : "transparent",
          borderWidth: kind === "secondary" ? tokens.border.hairline : 0,
          borderColor: color.line,
        },
        // Pressed: dim the control. Disabled: dimmer still, and the label carries the state too (accessibilityState).
        pressed ? { opacity: tokens.state.pressedOpacity } : null,
        disabled ? { opacity: tokens.state.disabledOpacity } : null,
      ]}
    >
      <View style={{ pointerEvents: "none" }}>
        <Text role="small" bold tone={textTone} underline={isLink} style={{ textAlign: "center" }}>
          {label}
        </Text>
      </View>
    </Tap>
  );
}
