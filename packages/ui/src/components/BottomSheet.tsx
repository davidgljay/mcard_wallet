import { useEffect, useMemo, useRef, type ComponentRef } from "react";
import { Animated, Easing, Modal, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTheme } from "../theme/ThemeProvider";
import { Button } from "./Button";
import { parseCubicBezier } from "./cardGeometry";
import { Tap } from "./Tap";
import { Text } from "./Text";
import { useReducedMotion } from "./useReducedMotion";

// Layout-only: how dark the scrim gets. There is no scrim token yet (reported as a gap); the cardFade base (black) stands in for the colour.
const SCRIM_OPACITY = 0.4;

export type BottomSheetProps = {
  visible: boolean;
  title: string;
  body?: string;
  /** The one primary action. */
  confirmLabel: string;
  onConfirm: () => void;
  /** Secondary action label (default "Cancel"). */
  cancelLabel?: string;
  /** Called by the cancel button, a tap on the scrim, Android back and the web Escape key. */
  onClose: () => void;
};

/**
 * Confirmation sheet (Brief 03 D8): slides up from the bottom over `motion.stackFanMs`, with a scrim, a grab handle,
 * a title, text, a primary and a secondary action stacked full-width. Centred at `layout.maxContent` on wide screens.
 *
 * Not ours to draw: the phone's own passkey / Face ID / fingerprint prompt appears on top of this sheet
 * (strategic plan, "Look and feel"). The prototype's FaceIdSheet is a fake of that prompt and is deliberately not ported.
 */
export function BottomSheet({ visible, title, body, confirmLabel, onConfirm, cancelLabel = "Cancel", onClose }: BottomSheetProps) {
  const { color, tokens } = useTheme();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const reduced = useReducedMotion();
  const progress = useRef(new Animated.Value(0)).current;
  const titleRef = useRef<ComponentRef<typeof View>>(null);

  useEffect(() => {
    if (!visible) {
      progress.setValue(0);
      return;
    }
    if (reduced) {
      progress.setValue(1);
    } else {
      const [a, b, c, d] = parseCubicBezier(tokens.motion.easing);
      Animated.timing(progress, { toValue: 1, duration: tokens.motion.stackFanMs, easing: Easing.bezier(a, b, c, d), useNativeDriver: false }).start();
    }
    // Move focus into the sheet. Modal mounts its content a beat after `visible` flips, so wait one frame.
    const id = setTimeout(() => titleRef.current?.focus?.(), 50);
    return () => clearTimeout(id);
  }, [visible, reduced, progress, tokens.motion.easing, tokens.motion.stackFanMs]);

  const scrimOpacity = useMemo(() => progress.interpolate({ inputRange: [0, 1], outputRange: [0, SCRIM_OPACITY] }), [progress]);
  const translateY = useMemo(() => progress.interpolate({ inputRange: [0, 1], outputRange: [height, 0] }), [progress, height]);

  return (
    <Modal transparent visible={visible} animationType="none" onRequestClose={onClose} statusBarTranslucent>
      <View style={{ flex: 1, justifyContent: "flex-end" }}>
        <Animated.View style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, opacity: scrimOpacity, backgroundColor: tokens.cardFade.base }}>
          {/* The scrim: a tap closes. Hidden from assistive tech (Cancel is the accessible way out). */}
          <Tap accessible={false} focusable={false} onPress={onClose} style={{ flex: 1 }} />
        </Animated.View>
        <Animated.View
          accessibilityViewIsModal
          aria-modal
          role="dialog"
          style={{
            alignSelf: "center",
            width: "100%",
            maxWidth: tokens.layout.maxContent,
            backgroundColor: color.surface,
            borderTopLeftRadius: tokens.radius.panel,
            borderTopRightRadius: tokens.radius.panel,
            boxShadow: tokens.elevation.overlay,
            paddingTop: tokens.space[3],
            paddingHorizontal: tokens.layout.pageMargin,
            paddingBottom: insets.bottom + tokens.layout.pageMargin,
            gap: tokens.space[4],
            transform: [{ translateY }],
          }}
        >
          <View
            style={{ alignSelf: "center", width: tokens.size.target, height: tokens.space[1], borderRadius: tokens.radius.pill, backgroundColor: color.line }}
          />
          <View ref={titleRef} focusable accessible accessibilityRole="header" style={{ gap: tokens.space[2] }}>
            <Text role="h3">{title}</Text>
            {body ? <Text role="body">{body}</Text> : null}
          </View>
          <View style={{ gap: tokens.space[2] }}>
            <Button block label={confirmLabel} onPress={onConfirm} />
            <Button block kind="secondary" label={cancelLabel} onPress={onClose} />
          </View>
        </Animated.View>
      </View>
    </Modal>
  );
}
