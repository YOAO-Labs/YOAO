import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { HexagonBackground } from "@/components/animate-ui/backgrounds/hexagon";
import { Icon, type IconName } from "@/components/ui/Icon";
import type { PluginCategory, StaticCatalogPluginManifest } from "./pluginMarketTypes";
import styles from "./PluginCardCover.module.css";

const PURPOSE_FALLBACK_ICONS: Record<PluginCategory, IconName> = {
  ui_theme: "brush",
  workbench_preset: "key",
  notification_channel: "bell",
  inference: "cpu",
  trainer: "brain",
  format_adapter: "layers",
};

interface CategoryHexAccent {
  tint: string;
  hoverBg: string;
  hoverBorder: string;
  emblemBg: string;
  emblemBorder: string;
  emblemFg: string;
}

const CATEGORY_HEX_ACCENTS: Record<PluginCategory, CategoryHexAccent> = {
  inference: {
    tint: "rgba(37, 99, 235, 0.16)",
    hoverBg: "rgba(37, 99, 235, 0.22)",
    hoverBorder: "rgba(59, 130, 246, 0.55)",
    emblemBg: "rgba(15, 23, 66, 0.88)",
    emblemBorder: "rgba(96, 165, 250, 0.45)",
    emblemFg: "#bfdbfe",
  },
  trainer: {
    tint: "rgba(13, 148, 136, 0.16)",
    hoverBg: "rgba(13, 148, 136, 0.22)",
    hoverBorder: "rgba(45, 212, 191, 0.55)",
    emblemBg: "rgba(6, 44, 43, 0.88)",
    emblemBorder: "rgba(45, 212, 191, 0.45)",
    emblemFg: "#99f6e4",
  },
  notification_channel: {
    tint: "rgba(2, 132, 199, 0.16)",
    hoverBg: "rgba(14, 165, 233, 0.22)",
    hoverBorder: "rgba(56, 189, 248, 0.55)",
    emblemBg: "rgba(10, 36, 56, 0.88)",
    emblemBorder: "rgba(56, 189, 248, 0.45)",
    emblemFg: "#bae6fd",
  },
  format_adapter: {
    tint: "rgba(217, 119, 6, 0.15)",
    hoverBg: "rgba(245, 158, 11, 0.20)",
    hoverBorder: "rgba(251, 191, 36, 0.52)",
    emblemBg: "rgba(41, 24, 9, 0.88)",
    emblemBorder: "rgba(251, 191, 36, 0.45)",
    emblemFg: "#fde68a",
  },
  workbench_preset: {
    tint: "rgba(124, 58, 237, 0.15)",
    hoverBg: "rgba(139, 92, 246, 0.22)",
    hoverBorder: "rgba(167, 139, 250, 0.55)",
    emblemBg: "rgba(30, 27, 75, 0.88)",
    emblemBorder: "rgba(167, 139, 250, 0.45)",
    emblemFg: "#ddd6fe",
  },
  ui_theme: {
    tint: "rgba(100, 116, 139, 0.12)",
    hoverBg: "rgba(148, 163, 184, 0.20)",
    hoverBorder: "rgba(148, 163, 184, 0.48)",
    emblemBg: "rgba(15, 23, 42, 0.88)",
    emblemBorder: "rgba(255, 255, 255, 0.28)",
    emblemFg: "#ffffff",
  },
};

function PluginBrandMark({ item }: { item: StaticCatalogPluginManifest }): ReactNode {
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [item.brandIconSrc]);

  if (item.brandIconSrc && !imgFailed) {
    return (
      <img
        src={item.brandIconSrc}
        alt=""
        className={styles.emblemImg}
        loading="lazy"
        onError={() => setImgFailed(true)}
      />
    );
  }
  return <Icon name={PURPOSE_FALLBACK_ICONS[item.category]} size={28} />;
}

export interface PluginCardCoverProps {
  item: StaticCatalogPluginManifest;
  topLeft?: ReactNode;
  topRight?: ReactNode;
}

export function PluginCardCover({ item, topLeft, topRight }: PluginCardCoverProps): ReactNode {
  const accent = CATEGORY_HEX_ACCENTS[item.category];
  const isTheme = item.category === "ui_theme";
  const lightPalette = isTheme
    ? (item.themePayload.modes?.light ??
      (item.themePayload.baseAppearance === "light" ? item.themePayload.tokens : undefined))
    : undefined;
  const darkPalette = isTheme
    ? (item.themePayload.modes?.dark ??
      (item.themePayload.baseAppearance === "dark" ? item.themePayload.tokens : undefined))
    : undefined;

  const themeAccent = isTheme
    ? (darkPalette?.["--sc-ring"] ?? lightPalette?.["--sc-ring"])
    : undefined;

  const hexStyle = {
    "--cover-tint": accent.tint,
    "--hex-hover-bg": accent.hoverBg,
    "--hex-hover-border": themeAccent ?? accent.hoverBorder,
    "--emblem-bg": accent.emblemBg,
    "--emblem-border": themeAccent ?? accent.emblemBorder,
    "--emblem-fg": accent.emblemFg,
  } as CSSProperties;

  return (
    <div
      className={styles.cover}
      // eslint-disable-next-line no-restricted-syntax -- dynamic per-category CSS custom properties
      style={hexStyle}
    >
      <HexagonBackground
        hexagonSize={48}
        hexagonMargin={2}
        // eslint-disable-next-line no-restricted-syntax -- dynamic per-category CSS custom properties
        style={hexStyle}
      >
        <div className={styles.hexTint} aria-hidden="true" />

        {topLeft && <div className={styles.cornerTopLeft}>{topLeft}</div>}
        {topRight && <div className={styles.cornerTopRight}>{topRight}</div>}

        <div className={styles.emblemWrap}>
          <div className={styles.emblemCircle}>
            <PluginBrandMark item={item} />
          </div>
        </div>

        {isTheme && (
          <div className={styles.themeSwatchRow} aria-hidden="true">
            {lightPalette && (
              <span
                className={styles.themeSwatchPill}
                // eslint-disable-next-line no-restricted-syntax -- dynamic theme swatch preview colors
                style={{
                  backgroundColor: lightPalette["--sc-background"],
                  color: lightPalette["--sc-foreground"],
                }}
              >
                <span
                  className={styles.themeSwatchDot}
                  // eslint-disable-next-line no-restricted-syntax -- dynamic theme accent swatch dot
                  style={{
                    backgroundColor: lightPalette["--sc-primary"] ?? lightPalette["--sc-ring"],
                  }}
                />
                亮色
              </span>
            )}
            {darkPalette && (
              <span
                className={styles.themeSwatchPill}
                // eslint-disable-next-line no-restricted-syntax -- dynamic theme swatch preview colors
                style={{
                  backgroundColor: darkPalette["--sc-background"],
                  color: darkPalette["--sc-foreground"],
                }}
              >
                <span
                  className={styles.themeSwatchDot}
                  // eslint-disable-next-line no-restricted-syntax -- dynamic theme accent swatch dot
                  style={{
                    backgroundColor: darkPalette["--sc-primary"] ?? darkPalette["--sc-ring"],
                  }}
                />
                暗色
              </span>
            )}
          </div>
        )}
      </HexagonBackground>
    </div>
  );
}
