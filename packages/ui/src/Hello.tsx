import { StyleSheet, Text, View } from "react-native";

/** Hello component for the 2.1 scaffold. Styling is a placeholder until the theme lands in 2.2. */
export function Hello({ detail }: { detail?: string }) {
  return (
    <View style={styles.root}>
      <Text accessibilityRole="header" style={styles.title}>
        My Cards
      </Text>
      {detail ? <Text>{detail}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, alignItems: "center", justifyContent: "center" },
  title: { fontSize: 24, fontWeight: "600" },
});
