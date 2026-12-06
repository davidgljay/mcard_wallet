import { useEffect, useMemo, useState } from "react";
import { useLocalSearchParams } from "expo-router";
import type { CardView, ServicesResult } from "@mcard/core";
import { isMockScenario, MockCore, type MockScenario } from "@mcard/core/mock";
import { CardFace, CardStack, cardFaceStatus, granterForCard, Header, ScreenLayout, Text, useTheme } from "@mcard/ui";
import { View } from "react-native";
import { useBack } from "../src/navigation";

// My Cards on MockCore at /kit-cards?scenario=has-cards|new-person|early-adopter|recovery-waiting|recovery-alert|all-statuses.
// Only the app shell may import the mock; ui gets plain card views.
const WIDTH = 284;

export default function KitCardsScreen() {
  const { scenario: param } = useLocalSearchParams<{ scenario?: string }>();
  const scenario: MockScenario = isMockScenario(param) ? param : "has-cards";
  const core = useMemo(() => new MockCore({ scenario, latencyMs: 150 }), [scenario]);
  const { tokens } = useTheme();
  const back = useBack();
  const [cards, setCards] = useState<readonly CardView[] | undefined>();
  const [opened, setOpened] = useState<CardView | undefined>();
  const [services, setServices] = useState<ServicesResult | undefined>();

  useEffect(() => {
    const stop = core.watchCards(setCards);
    return () => {
      stop();
      core.dispose();
    };
  }, [core]);

  useEffect(() => {
    setOpened(undefined);
  }, [scenario]);

  useEffect(() => {
    setServices(undefined);
    if (!opened) return;
    let live = true;
    void core.listServices(opened.id).then((r) => live && setServices(r));
    return () => {
      live = false;
    };
  }, [core, opened]);

  const current = opened ? cards?.find((c) => c.id === opened.id) : undefined;
  const stack = (cards ?? []).map((c) => ({
    id: c.id,
    name: c.face.communityName,
    typeLabel: c.face.typeLabel,
    holder: c.face.holderName ?? "",
    face: { kind: "granter" as const, granter: granterForCard(c.id) },
    status: cardFaceStatus(c.status),
  }));

  return (
    <ScreenLayout title="My Cards" header={<Header onBack={back} />}>
      <Text role="small" tone="muted">
        Scenario: {scenario}. Fixture data only.
      </Text>
      {cards === undefined ? <Text role="body">Loading…</Text> : null}
      {cards?.length === 0 ? <Text role="body">No cards yet.</Text> : null}
      {stack.length > 0 ? <CardStack width={WIDTH} cards={stack} onPress={(i) => setOpened(cards?.[i])} /> : null}
      {current ? (
        <View style={{ gap: tokens.space[3] }}>
          <CardFace
            width={WIDTH}
            name={current.face.communityName}
            typeLabel={current.face.typeLabel}
            holder={current.face.holderName ?? ""}
            face={{ kind: "granter", granter: granterForCard(current.id) }}
            status={cardFaceStatus(current.status)}
          />
          <Text role="small" tone="muted">
            Status: {current.status.kind}
          </Text>
          {services === undefined ? (
            <Text role="body">Loading…</Text>
          ) : services.status === "ok" ? (
            <Text role="body">Opens: {services.services.map((s) => s.name).join(", ")}</Text>
          ) : services.status === "none" ? (
            <Text role="body">Nothing to open yet</Text>
          ) : (
            <Text role="body">Couldn't load this card's sites.</Text>
          )}
        </View>
      ) : null}
    </ScreenLayout>
  );
}
