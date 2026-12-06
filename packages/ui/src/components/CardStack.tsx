import { useEffect, useMemo, useRef } from "react";
import { Animated, Easing, View } from "react-native";
import { useTheme } from "../theme/ThemeProvider";
import { CardFace, type CardFaceProps } from "./CardFace";
import { cardGeometry, cardTextStrip, parseCubicBezier } from "./cardGeometry";
import { stackOffsets } from "./stackOffsets";
import { useReducedMotion } from "./useReducedMotion";

export type StackCard = Omit<CardFaceProps, "width" | "onPress" | "hideChip"> & { id: string };

export type CardStackProps = {
  cards: StackCard[];
  width: number;
  onPress: (index: number) => void;
};

/**
 * My Cards (guide section 4). Cards overlap from the top; each back card keeps a strip of `card.stackPeek` of its height,
 * or more if needed so its name and type line are fully visible (`cardTextStrip`).
 * Front card = the LAST in `cards` (as in the prototype): it sits on top, is shown in full, and is the only one with a status chip.
 * The stack fans out on mount over `motion.stackFanMs`; with reduce-motion on it simply appears.
 */
export function CardStack({ cards, width, onPress }: CardStackProps) {
  const { tokens } = useTheme();
  const g = cardGeometry(width);
  const layout = useMemo(() => stackOffsets(cards.length, g.height, tokens.card.stackPeek, cardTextStrip(width)), [cards.length, g.height, tokens.card.stackPeek, width]);
  const reduced = useReducedMotion();
  const progress = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (reduced === null) return; // not known yet: stay collapsed for a moment rather than animate against the person's wish
    if (reduced) {
      progress.setValue(1);
      return;
    }
    progress.setValue(0);
    const [a, b, c, d] = parseCubicBezier(tokens.motion.easing);
    const run = Animated.timing(progress, {
      toValue: 1,
      duration: tokens.motion.stackFanMs,
      easing: Easing.bezier(a, b, c, d),
      // translateY on the JS driver keeps one code path for native and web (the native driver is not available on web).
      useNativeDriver: false,
    });
    run.start();
    return () => run.stop();
  }, [reduced, progress, tokens.motion.easing, tokens.motion.stackFanMs]);

  return (
    <View style={{ width, height: layout.height }} accessibilityRole="list">
      {cards.map((card, i) => {
        const { id, ...face } = card;
        const front = i === cards.length - 1;
        return (
          <Animated.View
            key={id}
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              zIndex: i,
              transform: [{ translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [0, layout.offsets[i] ?? 0] }) }],
            }}
          >
            <CardFace {...face} width={width} hideChip={!front} onPress={() => onPress(i)} />
          </Animated.View>
        );
      })}
    </View>
  );
}
