import { Image, View, type ImageSourcePropType } from "react-native";
import { useTheme } from "../theme/ThemeProvider";
import { cardGeometry, cardTitleSize, fadeGradient } from "./cardGeometry";
import { Icon } from "./Icon";
import { Tap } from "./Tap";
import { Text } from "./Text";

export type CardStatus = "verified" | "checking" | "ended" | "none";

export type CardFaceKind =
  | { kind: "granter"; /** A name from the 12 granter colours (tokens.granter), e.g. "Forest". */ granter: string }
  | { kind: "image"; uri: string }
  | { kind: "default" };

export type CardFaceProps = {
  width: number;
  name: string;
  typeLabel: string;
  holder: string;
  face: CardFaceKind;
  /** The granter's logo. Without one the badge shows the first letter of the name. */
  logo?: ImageSourcePropType;
  status: CardStatus;
  onPress?: () => void;
  /** Hide the status chip even though `status` is set (back cards in a stack). The spoken label still carries the status. */
  hideChip?: boolean;
};

const STATUS_WORD: Record<CardStatus, string> = { verified: "Verified", checking: "Checking", ended: "Ended", none: "" };

export function cardAccessibleLabel(p: Pick<CardFaceProps, "name" | "typeLabel" | "holder" | "status">): string {
  return [p.name, p.typeLabel, p.holder, STATUS_WORD[p.status]].filter(Boolean).join(", ");
}

/** The card object (guide section 4): credit-card proportions, real-card corners, the granter's face and our frame. */
export function CardFace({ width, name, typeLabel, holder, face, logo, status, onPress, hideChip }: CardFaceProps) {
  const { color, tokens, fonts } = useTheme();
  const g = cardGeometry(width);

  // Face colours. Granter and default faces use their paired text colour and carry no fade.
  const granter = face.kind === "granter" ? tokens.granter.find((x) => x.name === face.granter) : undefined;
  const bg = face.kind === "granter" ? (granter?.bg ?? tokens.defaultFace.bg) : tokens.defaultFace.bg;
  const textColor = face.kind === "image" ? color.onCard : face.kind === "granter" ? (granter?.text ?? tokens.defaultFace.text) : tokens.defaultFace.text;

  const titleSize = cardTitleSize(width);
  const ended = status === "ended";
  const fill = { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 } as const;

  const body = (
    <View
      style={{
        position: "relative", // react-native-web defaults Views to static; anchor the absolute layers
        width: g.width,
        height: g.height,
        borderRadius: g.radius,
        boxShadow: tokens.elevation.card,
        backgroundColor: bg,
      }}
    >
      {/*
        Ended: the face turns greyscale (guide section 4). RN 0.88 `filter: grayscale()` is implemented on Android
        (API 31+ only; older Android ignores it) and on iOS (via the SwiftUI filter wrapper) and works on web as CSS.
        No platform branch: we use the style everywhere. OPEN ISSUE: verify on a real iOS device and on Android < 12.
        The chip sits outside this layer so it keeps its own colours.
      */}
      <View
        style={[
          fill,
          { borderRadius: g.radius, overflow: "hidden", backgroundColor: bg },
          ended ? { filter: "grayscale(1)" } : null,
        ]}
      >
        {face.kind === "image" ? (
          <>
            <Image source={{ uri: face.uri }} resizeMode="cover" accessibilityElementsHidden style={fill} />
            <View style={[fill, { backgroundImage: fadeGradient() }]} />
          </>
        ) : null}

        <View style={{ position: "absolute", top: g.inset, left: g.inset, right: g.inset, flexDirection: "row", alignItems: "flex-start", gap: tokens.space[2] }}>
          <View
            style={{
              width: g.logo,
              height: g.logo,
              borderRadius: g.logo / 2,
              overflow: "hidden",
              backgroundColor: tokens.card.logoBadge,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            {logo ? (
              <Image source={logo} resizeMode="contain" style={{ width: g.logo, height: g.logo }} />
            ) : (
              // No logo supplied: the initial in the white badge (guide 7b: no generated avatars). Open assumption.
              <Text bold style={{ color: tokens.card.logoInk, fontFamily: fonts.bold, fontSize: Math.round(g.logo * 0.55), lineHeight: Math.round(g.logo * 0.7) }}>
                {name.trim().charAt(0).toUpperCase()}
              </Text>
            )}
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text
              role="h3"
              numberOfLines={1}
              style={{ color: textColor, fontSize: titleSize, lineHeight: Math.round(titleSize * tokens.type.h3.line) }}
            >
              {name}
            </Text>
            <Text role="meta" numberOfLines={1} style={{ color: textColor }}>
              {`${typeLabel} · ${holder}`}
            </Text>
          </View>
        </View>
      </View>

      {status !== "none" && !hideChip ? (
        <View
          style={{
            position: "absolute",
            right: g.inset,
            bottom: g.inset,
            flexDirection: "row",
            alignItems: "center",
            gap: tokens.space[1],
            backgroundColor: color.surface,
            borderRadius: tokens.radius.pill,
            paddingVertical: tokens.card.chipPadY,
            paddingHorizontal: tokens.card.chipPadX,
          }}
        >
          {status === "verified" ? <Icon name="CheckCircle" size="sm" tone="verified" /> : null}
          <Text role="meta" bold tone={status === "verified" ? "verified" : status === "checking" ? "muted" : "revoked"}>
            {status === "verified" ? "Verified" : status === "checking" ? "Checking…" : "Ended"}
          </Text>
        </View>
      ) : null}
    </View>
  );

  const label = cardAccessibleLabel({ name, typeLabel, holder, status });
  if (onPress) {
    return (
      <Tap accessibilityRole="button" accessibilityLabel={label} onPress={onPress} style={{ width: g.width, borderRadius: g.radius }}>
        <View style={{ pointerEvents: "none" }}>{body}</View>
      </Tap>
    );
  }
  return (
    <View accessible accessibilityRole="image" accessibilityLabel={label}>
      {body}
    </View>
  );
}
