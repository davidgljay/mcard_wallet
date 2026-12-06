import { KitFlowPreview } from "@mcard/ui";
import { useBack } from "../src/navigation";

// Flow-variant preview at /kit-flow: primary action pinned to the bottom with safe-area padding.
export default function KitFlowScreen() {
  return <KitFlowPreview onBack={useBack()} />;
}
