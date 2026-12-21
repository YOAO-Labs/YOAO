import type { BuiltinFormatVariant } from "@/api/generated/types.gen";
import { Badge } from "@/components/ui/Badge";

import { BUILTIN_CAPABILITY_LABELS, BUILTIN_MEDIA_TYPE_LABELS } from "./pluginMarketTypes";

export function FormatMediaBadges({ mediaTypes }: { mediaTypes: readonly string[] }) {
  return (
    <span className="inline-flex flex-wrap gap-1">
      {mediaTypes.map((media) => (
        <Badge key={media} variant="accent">
          {BUILTIN_MEDIA_TYPE_LABELS[media] ?? media}
        </Badge>
      ))}
    </span>
  );
}

export function BuiltinFormatVariants({
  variants,
}: {
  variants?: readonly BuiltinFormatVariant[];
}) {
  if (!variants?.length) return null;
  return (
    <div className="space-y-1.5">
      <h3 className="text-sm font-medium">格式变体</h3>
      <ul aria-label="格式变体" className="divide-y divide-border text-xs">
        {variants.map((variant) => (
          <li key={variant.format_id} className="flex flex-wrap items-center gap-x-2 gap-y-1 py-1">
            <span className="text-sm wrap-anywhere">{variant.label}</span>
            <FormatMediaBadges mediaTypes={variant.media_types} />
            <span className="text-muted-foreground">
              {variant.capabilities.map((cap) => BUILTIN_CAPABILITY_LABELS[cap] ?? cap).join(" / ")}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
