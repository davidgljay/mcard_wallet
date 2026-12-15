import { useId } from "react";
import { View } from "react-native";
import Svg, { Path, Rect, Text as SvgText, TextPath, Defs } from "react-native-svg";
import { useTheme } from "../theme/ThemeProvider";
import { limitStamps, stampPlacement, type StampSpec } from "./stampSpec";

// Dash patterns that leave a few small gaps in the border (sum = circumference / perimeter), so the ink looks pressed, not drawn.
const RING_DASH = "340 12 150 9 60 7"; // r = 92 -> 578
const RECT_DASH = "230 10 180 8 140 6 70"; // 216 x 106 -> 644

function MemberStamp({ year, word, ink, font }: { year: string; word: string; ink: string; font: string }) {
  const id = useId().replace(/[^a-z0-9]/gi, "");
  return (
    <Svg width={190} height={190} viewBox="0 0 200 200">
      <Defs>
        <Path id={`${id}t`} d="M38 100A62 62 0 0 1 162 100" />
        <Path id={`${id}b`} d="M26 100A74 74 0 0 0 174 100" />
      </Defs>
      <Path d="M100 8a92 92 0 1 1 -0.1 0" fill="none" stroke={ink} strokeWidth={3} strokeDasharray={RING_DASH} />
      <Path d="M100 22a78 78 0 1 1 -0.1 0" fill="none" stroke={ink} strokeWidth={1.5} />
      <SvgText fill={ink} fontFamily={font} fontSize={19} letterSpacing={3} textAnchor="middle">
        <TextPath href={`#${id}t`} startOffset="50%">
          MEMBER
        </TextPath>
      </SvgText>
      <SvgText x={100} y={113} fill={ink} fontFamily={font} fontSize={34} textAnchor="middle">
        {year}
      </SvgText>
      <SvgText fill={ink} fontFamily={font} fontSize={16} letterSpacing={3} textAnchor="middle">
        <TextPath href={`#${id}b`} startOffset="50%">
          {word}
        </TextPath>
      </SvgText>
    </Svg>
  );
}

function LibraryStamp({ label, date, ink, font }: { label: string; date: string; ink: string; font: string }) {
  return (
    <Svg width={220} height={110} viewBox="0 0 220 110">
      <Rect x={2} y={2} width={216} height={106} rx={4} fill="none" stroke={ink} strokeWidth={3} strokeDasharray={RECT_DASH} />
      <Rect x={9} y={9} width={202} height={92} rx={2} fill="none" stroke={ink} strokeWidth={1.5} />
      <SvgText x={110} y={34} fill={ink} fontFamily={font} fontSize={17} letterSpacing={2} textAnchor="middle">
        {label}
      </SvgText>
      <Path d="M22 43H198" stroke={ink} strokeWidth={1.5} />
      <SvgText x={110} y={60} fill={ink} fontFamily={font} fontSize={11} letterSpacing={3} textAnchor="middle">
        DATE DUE
      </SvgText>
      <SvgText x={110} y={89} fill={ink} fontFamily={font} fontSize={26} textAnchor="middle">
        {date}
      </SvgText>
    </Svg>
  );
}

/**
 * Printed-ephemera stamps (guide section 7): inline SVG in the primary ink at `ephemera.visibility`, at most
 * `ephemera.maxStampsPerScreen`, hidden from assistive tech, never carrying information. They sit in the margins
 * beside the content column and run off the screen edge, never behind text (see `stampPlacement`).
 * Place it as the first child of a full-size container; it fills that container and ignores touches.
 */
export function BackgroundStamps({
  stamps,
  width,
  height,
  contentLeft,
  contentRight,
}: {
  stamps: readonly StampSpec[];
  /** Screen size and the content column's horizontal bounds, all in px. */
  width: number;
  height: number;
  contentLeft: number;
  contentRight: number;
}) {
  const { color, tokens, fonts } = useTheme();
  const shown = limitStamps(stamps, tokens.ephemera.maxStampsPerScreen);
  const placed = stampPlacement(width, height, contentLeft, contentRight, shown.map((s) => s.kind), tokens.ephemera.maxStampsPerScreen);
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      aria-hidden
      style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, overflow: "hidden", pointerEvents: "none" }}
    >
      {placed.map((p) => {
        const s = shown[p.index]!;
        return (
          <View
            key={p.index}
            style={{
              position: "absolute",
              left: p.left,
              top: p.top,
              width: p.width,
              height: p.height,
              opacity: tokens.ephemera.visibility,
              transform: [{ rotate: `${p.rotateDeg}deg` }],
            }}
          >
            {s.kind === "member" ? (
              <MemberStamp year={s.year} word={s.word} ink={color.primary} font={fonts.bold} />
            ) : (
              <LibraryStamp label={s.label} date={s.date} ink={color.primary} font={fonts.bold} />
            )}
          </View>
        );
      })}
    </View>
  );
}
