import { StyleSheet, Text, View } from "react-native";
import { useTheme } from "./theme/ThemeProvider";

/** Hello component for the 2.1 scaffold, now styled only from the theme. */
export function Hello({ detail }: { detail?: string }) {
  const { color, textStyle, tokens } = useTheme();
  return (
    <View style={[styles.root, { backgroundColor: color.bg, padding: tokens.layout.pageMargin, gap: tokens.space[2] }]}>
      <Text accessibilityRole="header" style={[textStyle("h1"), { color: color.ink }]}>
        My Cards
      </Text>
      {detail ? <Text style={[textStyle("small"), { color: color.muted }]}>{detail}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, alignItems: "center", justifyContent: "center" },
});
