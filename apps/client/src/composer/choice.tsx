import { ChevronDown } from "lucide-react";

/** One quiet choice inside the box: its value, and the device's own list over the whole button. */
export function Choice({
  value,
  options,
  label,
  testID,
  disabled,
  onChoose,
}: {
  value: string;
  options: readonly { id: string; name: string }[];
  label: string;
  testID: string;
  disabled?: boolean;
  onChoose: (id: string) => void;
}) {
  return (
    <label className="relative flex min-h-11 min-w-0 items-center gap-1 pr-2 pl-3 text-xs text-muted-foreground hover:text-foreground sm:min-h-9">
      <span className="truncate">
        {options.find((o) => o.id === value)?.name}
      </span>
      <ChevronDown aria-hidden className="size-3.5 shrink-0" />
      {/* 16px, or a phone zooms in on it. */}
      <select
        value={value}
        disabled={disabled}
        onChange={(e) => onChoose(e.target.value)}
        aria-label={label}
        data-testid={testID}
        className="absolute inset-0 w-full cursor-pointer appearance-none text-base opacity-0"
      >
        {options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.name}
          </option>
        ))}
      </select>
    </label>
  );
}
