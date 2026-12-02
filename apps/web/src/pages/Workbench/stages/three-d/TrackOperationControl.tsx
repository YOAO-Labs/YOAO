import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";

export interface TrackOperationOption {
  value: string;
  label: string;
  disabled: boolean;
}

export interface TrackOperationControlProps {
  value: string;
  options: TrackOperationOption[];
  onChange: (next: string) => void;
}

export default function TrackOperationControl({
  value,
  options,
  onChange,
}: TrackOperationControlProps) {
  return (
    <SegmentedControl
      aria-label="轨迹生命周期操作"
      value={value}
      onValueChange={(next) => {
        if (next) onChange(next);
      }}
      className="grid w-full grid-cols-3"
    >
      {options.map((item) => (
        <SegmentedControlItem key={item.value} value={item.value} disabled={item.disabled}>
          {item.label}
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
  );
}
