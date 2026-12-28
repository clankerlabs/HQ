import type { ComponentProps } from "react";
import { cn } from "./utils.js";

function Input({ className, type, ...props }: ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        "flex h-11 w-full min-w-0 rounded-(--radius-control) border border-input bg-card px-3 py-1 text-base text-foreground transition-colors outline-none placeholder:text-dim disabled:cursor-not-allowed disabled:opacity-50 md:text-sm",
        "focus-visible:border-primary",
        "aria-invalid:border-destructive",
        className,
      )}
      {...props}
    />
  );
}

export { Input };
