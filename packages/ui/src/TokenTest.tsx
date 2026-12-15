import type { ReactNode } from "react";
import { Pressable, ScrollView, Text, View, type ViewStyle } from "react-native";
import { cardRadius, type TypeRole } from "./theme";
import { useTheme } from "./theme/ThemeProvider";

// Layout-only constants (not visual tokens): sizes taken from the guide's test.html.
const SWATCH_WIDTH = 118;
const SAMPLE_CARD_WIDTH = 300;
/** The fade overlay's base colour is not a token: tokens.cardFade carries alpha stops only (build.py hardcodes black). */
const FADE_BASE_RGB = "0,0,0";

/** Order of the type scale on the page, large to small. */
const TYPE_ORDER = ["display", "h1", "h2", "h3", "lead", "body", "small", "meta"] as const satisfies readonly TypeRole[];

/** Mirrors design_briefs/visual_guide/tokens/test.html, built only from the theme. */
export function TokenTest() {
  const { mode, color, tokens, textStyle, fonts, setOverride } = useTheme();
  const hairline = { borderWidth: tokens.border.hairline, borderColor: color.line } as const;

  const Heading = ({ children, level = 2 }: { children: ReactNode; level?: 1 | 2 }) => (
    <Text
      role="heading"
      aria-level={level}
      style={[
        textStyle(level === 1 ? "h1" : "h2"),
        { color: color.ink, marginTop: tokens.layout.sectionGap, marginBottom: tokens.space[3] },
      ]}
    >
      {children}
    </Text>
  );

  const Button = ({ label, primary, onPress }: { label: string; primary?: boolean; onPress?: () => void }) => (
    <Pressable
      role="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={[
        {
          minHeight: tokens.size.target,
          paddingHorizontal: tokens.space[5],
          borderRadius: tokens.radius.control,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: primary ? color.primary : "transparent",
        },
        primary ? null : hairline,
      ]}
    >
      <Text style={[textStyle("small"), { fontFamily: fonts.bold, color: primary ? color.onPrimary : color.ink }]}>{label}</Text>
    </Pressable>
  );

  const Swatch = ({ label, bg, children }: { label: string; bg: string; children?: ReactNode }) => (
    <View
      style={[
        { width: SWATCH_WIDTH, borderRadius: tokens.radius.panel, overflow: "hidden", backgroundColor: color.surface },
        hairline,
      ]}
    >
      <View style={{ height: tokens.size.target, backgroundColor: bg, alignItems: "center", justifyContent: "center" }}>{children}</View>
      <Text style={[textStyle("meta"), { color: color.ink, padding: tokens.space[2] }]}>{label}</Text>
    </View>
  );

  const Status = ({ text, bg, ink, bordered }: { text: string; bg: string; ink: string; bordered?: boolean }) => (
    <View
      style={[
        { backgroundColor: bg, borderRadius: tokens.radius.panel, paddingVertical: tokens.space[3], paddingHorizontal: tokens.space[4] },
        bordered ? hairline : null,
      ]}
    >
      <Text style={[textStyle("small"), { color: ink }]}>{text}</Text>
    </View>
  );

  const row: ViewStyle = { flexDirection: "row", flexWrap: "wrap", gap: tokens.space[3] };

  // Decorative sample art built only from token colours (test.html uses three one-off hex values here).
  const sand = tokens.granter.find((g) => g.name === "Sand")?.bg ?? tokens.defaultFace.bg;
  const olive = tokens.granter.find((g) => g.name === "Olive")?.bg ?? tokens.defaultFace.bg;
  const forest = tokens.granter.find((g) => g.name === "Forest")?.bg ?? tokens.defaultFace.bg;
  const faceGradient = `linear-gradient(160deg, ${sand}, ${olive} 60%, ${forest})`;
  const fadeGradient = `linear-gradient(to bottom, ${tokens.cardFade.stops
    .map(([pos, alpha]) => `rgba(${FADE_BASE_RGB},${alpha}) ${Math.round(pos * 100)}%`)
    .join(", ")})`;
  const inset = Math.round(SAMPLE_CARD_WIDTH * tokens.card.insetRatio);

  return (
    <ScrollView style={{ flex: 1, backgroundColor: color.bg }} contentContainerStyle={{ padding: tokens.layout.pageMargin, paddingBottom: tokens.space[8] }}>
      <View style={{ width: "100%", maxWidth: tokens.layout.maxContent, alignSelf: "center" }}>
        <View style={{ flexDirection: "row" }}>
          <Button label="Switch light/dark" onPress={() => setOverride(mode === "dark" ? "light" : "dark")} />
        </View>

        <Heading level={1}>Token test page</Heading>
        <Text style={[textStyle("body"), { color: color.ink }]}>
          Everything on this page uses only the generated theme (<Text style={{ fontFamily: fonts.mono, fontSize: tokens.type.meta.size, color: color.muted }}>tokens.generated.ts</Text>
          ). Generated from tokens.json by build.py. Current mode: {mode}.
        </Text>

        <Heading>Colour roles</Heading>
        <View style={row}>
          {(Object.keys(tokens.color.light) as (keyof typeof tokens.color.light)[]).map((role) => (
            <Swatch key={role} label={role} bg={color[role]} />
          ))}
        </View>

        <Heading>Granter colours</Heading>
        <View style={row}>
          {tokens.granter.map((g) => (
            <Swatch key={g.name} label={g.name} bg={g.bg}>
              <Text style={{ fontFamily: fonts.bold, fontSize: tokens.type.body.size, color: g.text }}>Aa</Text>
            </Swatch>
          ))}
        </View>

        <Heading>Type scale</Heading>
        <View>
          {TYPE_ORDER.map((name) => (
            <Text key={name} style={[textStyle(name), { color: color.ink, marginVertical: tokens.space[1] }]}>
              {name}: Maple Street Farm
            </Text>
          ))}
        </View>

        <Heading>Controls</Heading>
        <View style={[row, { alignItems: "center" }]}>
          <Button label="Accept card" primary />
          <Button label="Decline" />
          <Pressable role="link" accessibilityLabel="Read the assurances" style={{ minHeight: tokens.size.target, justifyContent: "center" }}>
            <Text style={[textStyle("body"), { color: color.link, textDecorationLine: "underline" }]}>Read the assurances</Text>
          </Pressable>
        </View>

        <Heading>Card</Heading>
        <View
          accessibilityLabel="Sample card: Maple Street Farm, Verified"
          style={{
            position: "relative", // anchors the absolute layers; react-native-web defaults Views to static
            width: SAMPLE_CARD_WIDTH,
            aspectRatio: tokens.size.cardAspect,
            borderRadius: cardRadius(SAMPLE_CARD_WIDTH),
            overflow: "hidden",
            boxShadow: tokens.elevation.card,
            backgroundColor: tokens.defaultFace.bg,
          }}
        >
          <View style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundImage: faceGradient }} />
          <View style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundImage: fadeGradient }} />
          <Text style={[textStyle("h3"), { position: "absolute", left: inset, top: inset, color: color.onCard }]}>Maple Street Farm</Text>
          <View
            style={{
              position: "absolute",
              right: inset,
              bottom: inset,
              backgroundColor: color.surface,
              borderRadius: tokens.radius.pill,
              paddingVertical: tokens.card.chipPadY,
              paddingHorizontal: tokens.card.chipPadX,
            }}
          >
            <Text style={[textStyle("meta"), { color: color.verified }]}>Verified</Text>
          </View>
        </View>

        <Heading>Status</Heading>
        <View style={{ gap: tokens.space[2] }}>
          <Status text="Last checked 3 days ago. We'll check again when you're online." bg={color.warnBg} ink={color.warnInk} />
          <Status text="This card has ended." bg={color.surface} ink={color.revoked} bordered />
          <Status text="Verified · Offered by Jo Alvarez" bg={color.surface} ink={color.verified} bordered />
          <Status text="We couldn't save that. Try again." bg={color.surface} ink={color.err} bordered />
        </View>

        <Text style={[textStyle("meta"), { fontFamily: fonts.mono, color: color.muted, marginTop: tokens.layout.sectionGap }]}>card 4f2a·9c01</Text>
      </View>
    </ScrollView>
  );
}
