import type { FormatDescriptor } from "@/api/maskFormats";

import { FormatPluginMarketLink } from "./FormatPluginMarketLink";

type Props = {
  id: string;
  formats: FormatDescriptor[];
  value: string;
  onChange: (formatId: string) => void;
  className: string;
  labelClassName: string;
  describedBy?: string;
  disabled?: boolean;
  onBeforeNavigateToPlugins?: () => void;
  pluginLinkNote?: string;
};

export function ImportFormatSelect({
  id,
  formats,
  value,
  onChange,
  className,
  labelClassName,
  describedBy,
  disabled,
  onBeforeNavigateToPlugins,
  pluginLinkNote,
}: Props) {
  const families = new Map<string, FormatDescriptor[]>();
  for (const format of formats) {
    const key = format.group ? `group:${format.group}` : format.format_id;
    const family = families.get(key);
    if (family) family.push(format);
    else families.set(key, [format]);
  }
  const entries = [...families.values()];
  const selected = entries.find((family) => family.some((item) => item.format_id === value));
  return (
    <>
      <label htmlFor={id} className={labelClassName}>
        格式
      </label>
      <select
        id={id}
        className={className}
        value={selected?.[0].format_id ?? ""}
        disabled={disabled}
        aria-describedby={describedBy}
        onChange={(event) => onChange(event.target.value)}
      >
        {!selected && <option value="" disabled hidden />}
        {entries.map(([first, ...rest]) => (
          <option key={first.format_id} value={first.format_id}>
            {rest.length ? first.group_label || first.label : first.label}
          </option>
        ))}
      </select>
      {selected && selected.length > 1 && (
        <>
          <label htmlFor={`${id}-variant`} className={labelClassName}>
            格式变体
          </label>
          <select
            id={`${id}-variant`}
            className={className}
            value={value}
            disabled={disabled}
            aria-describedby={describedBy}
            onChange={(event) => onChange(event.target.value)}
          >
            {selected.map((item) => (
              <option key={item.format_id} value={item.format_id}>
                {item.label}
              </option>
            ))}
          </select>
        </>
      )}
      <FormatPluginMarketLink onBeforeNavigate={onBeforeNavigateToPlugins} note={pluginLinkNote} />
    </>
  );
}
