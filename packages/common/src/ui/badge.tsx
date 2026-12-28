import type { ComponentProps } from "react";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "./utils.js";

// A status set as a label (the theme's label tokens); colour is the signal.
const badgeVariants = cva(
  "inline-flex w-fit shrink-0 items-center justify-center gap-1 overflow-hidden rounded-(--radius-control) border px-1.5 py-px font-label text-[11px] font-semibold tracking-(--label-tracking) whitespace-nowrap [text-transform:var(--label-case)] [&>svg]:pointer-events-none [&>svg]:size-3",
  {
    variants: {
      variant: {
        default: "border-primary bg-primary text-primary-foreground",
        secondary: "border-border text-subtle-foreground",
        destructive: "border-destructive/60 text-destructive",
        outline: "border-border text-foreground",
        success: "border-success/50 text-success",
        warning: "border-warning/60 text-warning",
      },
    },
    defaultVariants: { variant: "default" },
  },
);

function Badge({
  className,
  variant,
  ...props
}: ComponentProps<"span"> & VariantProps<typeof badgeVariants>) {
  return (
    <span
      data-slot="badge"
      className={cn(badgeVariants({ variant }), className)}
      {...props}
    />
  );
}

export { Badge };
