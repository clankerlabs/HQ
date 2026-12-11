/**
 * The web kit: the square, token-driven shadcn components the family's apps share. Colours, radius and
 * type come from the consumer's CSS custom properties (`--primary`, `--border`, ...), so a product
 * keeps its own palette; the components carry the shape. Peers: react, react-dom, radix-ui, vaul,
 * sonner, lucide-react, clsx, tailwind-merge, class-variance-authority; the consumer's Tailwind scans
 * this folder (`@source`).
 */
export * from "./avatar.js";
export * from "./badge.js";
export * from "./button.js";
export * from "./dialog.js";
export * from "./drawer.js";
export * from "./dropdown-menu.js";
export * from "./input.js";
export * from "./label.js";
export * from "./segmented.js";
export * from "./separator.js";
export * from "./sonner.js";
export * from "./state-panel.js";
export * from "./switch.js";
export * from "./textarea.js";
export * from "./utils.js";
