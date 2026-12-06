import { useState, type ReactNode } from "react";
import { View } from "react-native";
import { useTheme } from "./theme/ThemeProvider";
import { BottomSheet } from "./components/BottomSheet";
import { Button } from "./components/Button";
import { CardFace, type CardFaceKind, type CardStatus } from "./components/CardFace";
import { CardStack } from "./components/CardStack";
import { DisclosureList } from "./components/DisclosureList";
import { Header } from "./components/Header";
import { HistoryItem, Row, Section, TrustSteps } from "./components/ListParts";
import { Notice } from "./components/Notice";
import { ScreenLayout } from "./components/ScreenLayout";
import { SiteGrid } from "./components/SiteTile";
import type { StampSpec } from "./components/stampSpec";
import { Text } from "./components/Text";
import { ChosenName, VerifiedLine } from "./components/VerifiedLine";
import { KIT_SAMPLE_IMAGE } from "./kitSampleImage";

// Fixture data for the preview only (MockCore arrives in step 2.4).
const LARGE = 284;
const SMALL = 160;
const STATUSES: CardStatus[] = ["verified", "checking", "ended", "none"];
const HOLDER = "Lena Ortiz";

const FACES: { id: string; title: string; face: CardFaceKind; name: string; typeLabel: string }[] = [
  { id: "forest", title: "Granter colour: Forest", face: { kind: "granter", granter: "Forest" }, name: "Maple Street Farm", typeLabel: "Member" },
  { id: "brick", title: "Granter colour: Brick", face: { kind: "granter", granter: "Brick" }, name: "Northside Mutual Aid", typeLabel: "Neighbour" },
  { id: "ochre", title: "Granter colour: Ochre (light face)", face: { kind: "granter", granter: "Ochre" }, name: "Riverside Tool Library", typeLabel: "Member" },
  { id: "sand", title: "Granter colour: Sand (light face)", face: { kind: "granter", granter: "Sand" }, name: "Maple Street Farm", typeLabel: "Volunteer lead" },
  { id: "image", title: "Image face (fade over the top)", face: { kind: "image", uri: KIT_SAMPLE_IMAGE }, name: "Riverside Tool Library", typeLabel: "Borrower" },
  { id: "default", title: "Default face (no colour, no image)", face: { kind: "default" }, name: "Northside Mutual Aid", typeLabel: "Member" },
];

const STACK = [
  { id: "s1", name: "Northside Mutual Aid", typeLabel: "Member", holder: HOLDER, face: { kind: "granter", granter: "Brick" }, status: "verified" },
  { id: "s2", name: "Riverside Tool Library", typeLabel: "Borrower", holder: HOLDER, face: { kind: "granter", granter: "Ochre" }, status: "verified" },
  { id: "s3", name: "Maple Street Farm", typeLabel: "Volunteer lead", holder: HOLDER, face: { kind: "image", uri: KIT_SAMPLE_IMAGE }, status: "verified" },
  { id: "s4", name: "Maple Street Farm", typeLabel: "Member", holder: HOLDER, face: { kind: "granter", granter: "Forest" }, status: "verified" },
] satisfies { id: string; name: string; typeLabel: string; holder: string; face: CardFaceKind; status: CardStatus }[];

export const KIT_STAMPS: StampSpec[] = [
  { kind: "member", year: "2026", word: "FARM" },
  { kind: "library", label: "TOOL LIBRARY", date: "14 JAN 2027" },
];

function Group({ title, children }: { title: string; children: ReactNode }) {
  const { tokens } = useTheme();
  return (
    <Section title={title}>
      <View style={{ gap: tokens.space[4] }}>{children}</View>
    </Section>
  );
}

function Wrap({ children }: { children: ReactNode }) {
  const { tokens } = useTheme();
  return <View style={{ flexDirection: "row", flexWrap: "wrap", gap: tokens.space[4], alignItems: "flex-start" }}>{children}</View>;
}

/** Every kit component in every state, at /kit. Fixture data only. */
export function KitPreview({ onSettings }: { onSettings?: () => void }) {
  const { mode, setOverride, tokens } = useTheme();
  const [opened, setOpened] = useState<string>("none yet");
  const [sheet, setSheet] = useState(false);
  const [answer, setAnswer] = useState("none yet");

  return (
    <ScreenLayout title="Component kit" stamps={KIT_STAMPS} header={<Header onSettings={onSettings} />}>
      <View style={{ gap: tokens.space[3], alignItems: "flex-start" }}>
        <Text role="body">Current mode: {mode}. Fixture data only.</Text>
        <Button kind="secondary" label={mode === "dark" ? "Switch to light" : "Switch to dark"} onPress={() => setOverride(mode === "dark" ? "light" : "dark")} />
      </View>

      <Group title="Confirmation sheet">
        <Wrap>
          <Button kind="secondary" label="Show confirmation" onPress={() => setSheet(true)} />
        </Wrap>
        <Text role="small" tone="muted">
          Answer: {answer}
        </Text>
        <BottomSheet
          visible={sheet}
          title="Log in to Volunteer shifts?"
          body="You'll log in with your Maple Street Farm card. Volunteer shifts will see your name on this card and your card type."
          confirmLabel="Log in with your card"
          cancelLabel="Not now"
          onConfirm={() => {
            setAnswer("logged in");
            setSheet(false);
          }}
          onClose={() => {
            setAnswer("not now");
            setSheet(false);
          }}
        />
      </Group>

      <Group title="My Cards stack">
        <CardStack
          width={LARGE}
          cards={STACK.map((c) => ({ ...c }))}
          onPress={(i) => setOpened(STACK[i]?.name ? `${STACK[i]!.name} (${STACK[i]!.typeLabel})` : "?")}
        />
        <Text role="small" tone="muted">
          Opened: {opened}
        </Text>
      </Group>

      {FACES.map((f) => (
        <Group key={f.id} title={f.title}>
          <Wrap>
            {STATUSES.map((s) => (
              <CardFace key={s} width={LARGE} name={f.name} typeLabel={f.typeLabel} holder={HOLDER} face={f.face} status={s} />
            ))}
          </Wrap>
          <Wrap>
            {STATUSES.map((s) => (
              <CardFace key={s} width={SMALL} name={f.name} typeLabel={f.typeLabel} holder={HOLDER} face={f.face} status={s} />
            ))}
          </Wrap>
        </Group>
      ))}

      <Group title="Buttons">
        <Wrap>
          <Button label="Accept card" kind="primary" />
          <Button label="Not now" kind="secondary" />
          <Button label="Read the assurances" kind="link" />
        </Wrap>
        <Wrap>
          <Button label="Accept card" kind="primary" disabled />
          <Button label="Not now" kind="secondary" disabled />
          <Button label="Read the assurances" kind="link" disabled />
        </Wrap>
      </Group>

      <Group title="Verified line">
        <VerifiedLine relationship="Offered by Jo Alvarez, Volunteer lead" />
        <VerifiedLine relationship="Run by Maple Street Farm" />
        <VerifiedLine relationship="From Lena Ortiz, Mentor" />
      </Group>

      <Group title="Chosen names">
        <ChosenName name="Lena Ortiz" by="you" />
        <ChosenName name="Lena O." by="them" />
      </Group>

      <Group title="Notices">
        <Notice kind="stale">Last checked 3 days ago. We'll check again when you're online.</Notice>
        <Notice kind="ended">This card has ended.</Notice>
        <Notice kind="ended" statusWord="Ended" title="This invite has ended.">
          Ask the card granter for a new link.
        </Notice>
        <Notice kind="error" title="We couldn't save that.">
          Try again.
        </Notice>
        <Notice kind="info" title="Your cards stay on this phone.">
          You can use them without a connection.
        </Notice>
      </Group>

      <Group title="What this card unlocks">
        <SiteGrid
          items={[
            { id: "shifts", label: "Volunteer shifts", icon: "Calendar" },
            { id: "share", label: "Food share", icon: "Basket" },
            { id: "tools", label: "Tool library", icon: "Wrench" },
          ]}
          onAdd={() => undefined}
        />
      </Group>

      <Group title="Disclosure list">
        <DisclosureList
          heading="They'll see:"
          items={[
            { id: "name", icon: "User", text: "Your name on this card" },
            { id: "type", icon: "IdentificationCard", text: "Your card type" },
            { id: "current", icon: "CheckCircle", text: "That your card is current" },
          ]}
        />
      </Group>

      <Group title="Rows">
        <View>
          <Row label="Name on this card" value="Lena Ortiz" onPress={() => undefined} />
          <Row label="Card type" value="Member" />
        </View>
      </Group>

      <Group title="History">
        <View>
          <HistoryItem date="Dec 10" title="Note added by Jo Alvarez" detail="Finished the safety orientation." />
          <HistoryItem date="Nov 30" title="Card given to you" detail="From Jo Alvarez's invite link." />
        </View>
      </Group>

      <Group title="How we know this card is real">
        <TrustSteps
          steps={[
            { id: "site", title: "maplestreetfarm.org", detail: "The farm's website confirms its card types.", trusted: true, onPress: () => undefined },
            { id: "card", title: "Volunteer lead card", detail: "Given by Sam Rivera, Farm coordinator.", trusted: true },
            { id: "yours", title: "Your card", detail: "Offered by Jo Alvarez, Volunteer lead." },
          ]}
        />
      </Group>
    </ScreenLayout>
  );
}

/** The flow variant at /kit-flow: primary button and secondary link pinned to the bottom. */
export function KitFlowPreview({ onBack }: { onBack?: () => void }) {
  const { tokens } = useTheme();
  return (
    <ScreenLayout
      variant="flow"
      header={<Header onBack={onBack} backLabel="My Cards" />}
      title="Accept your card"
      stamps={KIT_STAMPS.slice(0, 1)}
      footer={
        <>
          <Button block label="Accept card" />
          <View style={{ alignItems: "center" }}>
            <Button kind="link" label="Not now" />
          </View>
        </>
      }
    >
      <VerifiedLine relationship="Offered by Jo Alvarez, Volunteer lead" />
      <View style={{ alignItems: "flex-start" }}>
        <CardFace width={LARGE} name="Maple Street Farm" typeLabel="Member" holder={HOLDER} face={{ kind: "granter", granter: "Forest" }} status="verified" />
      </View>
      <DisclosureList
        heading="They'll see:"
        items={[
          { id: "name", icon: "User", text: "Your name on this card" },
          { id: "type", icon: "IdentificationCard", text: "Your card type" },
          { id: "current", icon: "CheckCircle", text: "That your card is current" },
        ]}
      />
      <View style={{ height: tokens.space[8] * 6 }} accessibilityElementsHidden />
    </ScreenLayout>
  );
}

/** A stub Settings screen at /kit-settings, so back can be exercised with and without history. */
export function KitSettingsPreview({ onBack }: { onBack?: () => void }) {
  return (
    <ScreenLayout title="Settings" header={<Header onBack={onBack} backLabel="My Cards" />}>
      <Text role="body">Stub screen for the component kit. Back returns to the previous screen, or to My Cards when opened directly.</Text>
      <View>
        <Row label="Notifications" value="On" onPress={() => undefined} />
        <Row label="Passkey" value="Saved" />
      </View>
    </ScreenLayout>
  );
}
