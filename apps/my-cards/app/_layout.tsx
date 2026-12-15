import { useEffect } from "react";
import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { createErrorReporter } from "@mcard/core";
import { installGlobalErrorHandlers } from "@mcard/adapters";
import { ThemeProvider, useTheme } from "@mcard/ui";

function ThemedStack() {
  const { color, mode } = useTheme();
  return (
    <>
      <StatusBar style={mode === "dark" ? "light" : "dark"} />
      <Stack screenOptions={{ headerShown: false, gestureEnabled: true, contentStyle: { backgroundColor: color.bg } }} />
    </>
  );
}

export default function RootLayout() {
  // Uncaught errors go through the sanitising reporter: error type and file:line frames only, and no transport yet
  // (the default is a no-op), so nothing leaves the device until a first-party endpoint is chosen.
  useEffect(() => installGlobalErrorHandlers(createErrorReporter()), []);
  return (
    <ThemeProvider>
      <ThemedStack />
    </ThemeProvider>
  );
}
