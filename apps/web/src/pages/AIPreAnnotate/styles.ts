import type { CSSProperties } from "react";
export const CARD_PADDING = 16;
export const CARD_HEADER_PADDING_X = 16;
export const CARD_HEADER_PADDING_Y = 12;
export const FIELD_GAP = 12;

export const labelStyle: CSSProperties = {
  display: "block",
  fontSize: "var(--sc-text-xs)",
  fontWeight: 600,
  marginBottom: 6,
  color: "var(--sc-foreground)",
};

export const aliasChipStyle: CSSProperties = {
  fontSize: "var(--sc-text-xs)",
  padding: "3px 9px",
  background: "color-mix(in srgb, var(--sc-chart-4) 14%, transparent)",
  border: "1px solid var(--sc-border)",
  borderRadius: 999,
  color: "var(--sc-foreground)",
  cursor: "pointer",
  fontFamily: "inherit",
  display: "inline-flex",
  alignItems: "center",
  gap: 4,
  transition: "background 120ms ease, border-color 120ms ease",
};
