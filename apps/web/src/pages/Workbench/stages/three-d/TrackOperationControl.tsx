import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/react/segmented-control";
import { Button } from "@/components/ui/Button";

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
      className="grid grid-cols-3 gap-2"
    >
      {options.map((item) => (
        <SegmentedControlItem
          key={item.value}
          value={item.value}
          disabled={item.disabled}
          render={(props) => (
            <Button
              {...props}
              size="sm"
              variant={value === item.value ? "primary" : "default"}
              disabled={item.disabled}
            >
              {item.label}
            </Button>
          )}
        />
      ))}
    </SegmentedControl>
  );
}
