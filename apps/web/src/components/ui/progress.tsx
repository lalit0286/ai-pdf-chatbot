import { cn } from "@/lib/utils";

/** A determinate progress bar. `value` is 0 to 1. */
export function Progress({
  value,
  label,
  className,
}: {
  value: number;
  label: string;
  className?: string;
}) {
  const percent = Math.round(Math.min(1, Math.max(0, value)) * 100);
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      className={cn("bg-muted h-1.5 w-full overflow-hidden rounded-full", className)}
    >
      <div
        className="bg-primary h-full transition-[width] duration-200"
        style={{ width: `${percent}%` }}
      />
    </div>
  );
}
