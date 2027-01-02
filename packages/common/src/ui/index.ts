/**
 * The web kit: the square, token-driven shadcn components the family's apps share. Colours, radius and
 * type come from the consumer's CSS custom properties (`--primary`, `--border`, ...), so a product
 * keeps its own palette; the components carry the shape. Peers: react, react-dom, radix-ui, vaul,
 * sonner, lucide-react, clsx, tailwind-merge, class-variance-authority; the consumer's Tailwind scans
 * this folder (`@source`).
 */
export * from "./avatar.tsx";
export * from "./badge.tsx";
export * from "./button.tsx";
export * from "./dialog.tsx";
export * from "./drawer.tsx";
export * from "./dropdown-menu.tsx";
export * from "./input.tsx";
export * from "./label.tsx";
export * from "./popover.tsx";
export * from "./segmented.tsx";
export * from "./sonner.tsx";
export * from "./state-panel.tsx";
export * from "./switch.tsx";
export * from "./textarea.tsx";
export * from "./utils.ts";
