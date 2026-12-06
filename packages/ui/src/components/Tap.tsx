import { useRef, useState, type ReactNode } from "react";
import { Pressable, type PressableProps, type StyleProp, type ViewStyle } from "react-native";
import { useTheme } from "../theme/ThemeProvider";

export type TapState = { pressed: boolean; focusVisible: boolean };

export type TapProps = Omit<PressableProps, "style" | "children"> & {
  style?: StyleProp<ViewStyle> | ((state: TapState) => StyleProp<ViewStyle>);
  children?: ReactNode | ((state: TapState) => ReactNode);
};

/**
 * The kit's only Pressable (a test enforces it). It gives every control the same three things:
 * a minimum 44 px target (`tokens.size.target`), a visible keyboard focus ring (guide section 9), and the pressed state.
 *
 * Focus ring: the 3 px `color.focus` outline with the 2 px offset, drawn with the `outline*` style props, which
 * React Native 0.88 and react-native-web both support, so there is no platform branch. It shows on keyboard focus only:
 * a focus event that arrives while a pointer press is in progress (a mouse click or a tap, detected by pointerdown and press-in) is ignored.
 */
export function Tap({ style, children, onFocus, onBlur, onPressIn, onPressOut, onPointerDown, onPointerUp, onPointerCancel, ...rest }: TapProps) {
  const { color, tokens } = useTheme();
  const pointerDown = useRef(false);
  const [focusVisible, setFocusVisible] = useState(false);

  return (
    <Pressable
      {...rest}
      // pointerdown arrives before the browser moves focus on a mouse press, so a focus that follows it is not a keyboard focus.
      onPointerDown={(e) => {
        pointerDown.current = true;
        onPointerDown?.(e);
      }}
      onPointerUp={(e) => {
        pointerDown.current = false;
        onPointerUp?.(e);
      }}
      onPointerCancel={(e) => {
        pointerDown.current = false;
        onPointerCancel?.(e);
      }}
      onPressIn={(e) => {
        pointerDown.current = true;
        onPressIn?.(e);
      }}
      onPressOut={(e) => {
        pointerDown.current = false;
        onPressOut?.(e);
      }}
      onFocus={(e) => {
        setFocusVisible(!pointerDown.current);
        onFocus?.(e);
      }}
      onBlur={(e) => {
        pointerDown.current = false;
        setFocusVisible(false);
        onBlur?.(e);
      }}
      style={({ pressed }) => [
        { minHeight: tokens.size.target, minWidth: tokens.size.target },
        typeof style === "function" ? style({ pressed, focusVisible }) : style,
        focusVisible
          ? {
              outlineWidth: tokens.border.focus,
              outlineColor: color.focus,
              outlineOffset: tokens.border.focusOffset,
              outlineStyle: "solid",
            }
          : null,
      ]}
    >
      {({ pressed }) => (typeof children === "function" ? children({ pressed, focusVisible }) : children)}
    </Pressable>
  );
}
