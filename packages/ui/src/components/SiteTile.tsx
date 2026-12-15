import { Image, View, type ImageSourcePropType } from "react-native";
import { useTheme } from "../theme/ThemeProvider";
import { Icon, type IconName } from "./Icon";
import { Tap } from "./Tap";
import { Text } from "./Text";

export type SiteTileProps = {
  label: string;
  /** The site's own icon image. Never recoloured. */
  image?: ImageSourcePropType;
  /** Stand-in glyph when the site has no image. */
  icon?: IconName;
  onPress?: () => void;
};

const LABEL_WIDTH = 80; // layout-only: room for two short lines under a 52 px tile

/** "What this card unlocks" (guide section 5): a 52 px tile on surface with a hairline border, the label beneath. */
export function SiteTile({ label, image, icon, onPress }: SiteTileProps) {
  const { color, tokens } = useTheme();
  const tile = tokens.size.siteTile;
  return (
    <Tap
      accessibilityRole="link"
      accessibilityLabel={label}
      onPress={onPress}
      style={({ pressed }) => ({ width: LABEL_WIDTH, alignItems: "center", gap: tokens.space[1], opacity: pressed ? tokens.state.pressedOpacity : 1 })}
    >
      <View
        style={{
          width: tile,
          height: tile,
          borderRadius: tokens.radius.panel,
          backgroundColor: color.surface,
          borderWidth: tokens.border.hairline,
          borderColor: color.line,
          alignItems: "center",
          justifyContent: "center",
          overflow: "hidden",
        }}
      >
        {image ? <Image source={image} resizeMode="contain" style={{ width: tile * 0.6, height: tile * 0.6 }} accessibilityElementsHidden /> : null}
        {!image && icon ? <Icon name={icon} tone="ink" /> : null}
      </View>
      <Text role="small" numberOfLines={2} style={{ textAlign: "center" }}>
        {label}
      </Text>
    </Tap>
  );
}

export type SiteGridItem = SiteTileProps & { id: string };

export function SiteGrid({ items, onAdd, addLabel = "Add a resource" }: { items: SiteGridItem[]; onAdd?: () => void; addLabel?: string }) {
  const { color, tokens } = useTheme();
  const tile = tokens.size.siteTile;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: tokens.space[5] }}>
      {items.map(({ id, ...tileProps }) => (
        <SiteTile key={id} {...tileProps} />
      ))}
      {onAdd ? (
        <Tap
          accessibilityRole="button"
          accessibilityLabel={addLabel}
          onPress={onAdd}
          style={({ pressed }) => ({ width: LABEL_WIDTH, alignItems: "center", gap: tokens.space[1], opacity: pressed ? tokens.state.pressedOpacity : 1 })}
        >
          <View
            style={{
              width: tile,
              height: tile,
              borderRadius: tokens.radius.panel,
              borderWidth: tokens.border.hairline,
              borderColor: color.line,
              borderStyle: "dashed",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon name="Plus" tone="ink" />
          </View>
          <Text role="small" numberOfLines={2} style={{ textAlign: "center" }}>
            {addLabel}
          </Text>
        </Tap>
      ) : null}
    </View>
  );
}
