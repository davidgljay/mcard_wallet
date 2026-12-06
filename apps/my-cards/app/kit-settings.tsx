import { KitSettingsPreview } from "@mcard/ui";
import { useBack } from "../src/navigation";

// Stub Settings at /kit-settings: exercises Header back, with history and when deep-linked (falls back to "/").
export default function KitSettingsScreen() {
  return <KitSettingsPreview onBack={useBack()} />;
}
