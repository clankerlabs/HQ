// src/app/logo.tsx -- the logo, beside the app's name wherever the name stands (the sign-in screen, the top bar).
// One picture: the brand pack's public/icon.png (brands/README.md), so a team changes it without touching this file.

import { cn } from "@clankerlabs/common/ui";

export function Logo({ className }: { className?: string }) {
  return (
    <img
      src="/icon.png"
      alt=""
      className={cn("shrink-0 border border-border", className)}
      data-testid="logo"
    />
  );
}
