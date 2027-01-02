import type { ComponentProps } from "react";
import { cn } from "./utils.ts";

function Textarea({ className, ...props }: ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "flex field-sizing-content min-h-16 w-full resize-none rounded-(--radius-control) border border-input bg-card px-3 py-2 text-base text-foreground transition-colors outline-none placeholder:text-dim focus-visible:border-primary disabled:cursor-not-allowed disabled:opacity-50 md:text-sm",
        className,
      )}
      {...props}
    />
  );
}

export { Textarea };
