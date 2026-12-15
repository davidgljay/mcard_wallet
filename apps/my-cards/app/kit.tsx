import { useRouter } from "expo-router";
import { KitPreview } from "@mcard/ui";

// Component kit preview at /kit: every shared component in every state.
export default function KitScreen() {
  const router = useRouter();
  return <KitPreview onSettings={() => router.push("/kit-settings")} />;
}
