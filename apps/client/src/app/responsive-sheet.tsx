// A sheet that fits the screen -- one title, one description, one body, and
// the body mounts only while open, so a closed sheet holds no form state.
//
//   wide screen                       a dialog
//   phone, a list of actions          a drawer from the bottom (`form` unset)
//   phone, a sheet with a text field  a FULL-SCREEN PAGE (`form`): Cancel, the
//                                     title and the submit action in a header,
//                                     the field right under it
//
// Why a field never goes in a bottom sheet.  A drawer is `position: fixed;
// bottom: 0` of the LAYOUT viewport.  iOS Safari ignores
// `interactive-widget=resizes-content`: the keyboard covers the bottom of the
// page and only the visual viewport shrinks, so the drawer, and its field and
// button with it, ends up behind the keys.  The drawer library does try to
// lift itself (it listens to the visual viewport and moves the drawer by the
// keyboard's height), but the app corrects the same scroll offset from the
// same events (`useViewportHeight`), so the two moves cancel or double and the
// sheet jumps.  A page sized to the visible box does not depend on either: it
// is fixed to `--app-top` / `--app-height` (the visual viewport, kept by
// `useViewportHeight`), so the keyboard covers only what is below it, which is
// empty.  The drawer stays for lists of actions, where nothing takes focus.

import { createContext, useContext, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { Button } from "@clankerlabs/common/ui";
import { cn } from "@clankerlabs/common/ui";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@clankerlabs/common/ui";
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from "@clankerlabs/common/ui";
import { useBottomSheet, useNarrow } from "@/app/hooks.ts";
import { CHAT } from "@/copy/index.ts";

// The page's header slot, for the submit button of a form that lives in the body.
const PageContext = createContext<{ slot: HTMLDivElement | null } | null>(null);

/** What every sheet takes: open or not, the title, the description and the body. */
interface SheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title?: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
}

/**
 * The submit button of the sheet's form (`form` is the form's id). On a full-screen
 * page it stands in the header, wherever the body's form is; otherwise it is an
 * ordinary button at this place.
 */
export function SheetSubmit({
  form,
  disabled,
  testID,
  className,
  children,
}: {
  form: string;
  disabled?: boolean;
  testID?: string;
  className?: string;
  children?: ReactNode;
}) {
  const page = useContext(PageContext);
  if (page) {
    return page.slot
      ? createPortal(
          <Button
            type="submit"
            form={form}
            disabled={disabled}
            data-testid={testID}
            className="h-11 px-4"
          >
            {children}
          </Button>,
          page.slot,
        )
      : null;
  }
  return (
    <Button
      type="submit"
      form={form}
      disabled={disabled}
      data-testid={testID}
      className={className}
    >
      {children}
    </Button>
  );
}

/** True inside a full-screen page: the body leaves its own Cancel to the header. */
export const useSheetPage = () => !!useContext(PageContext);

function Page({
  open,
  onOpenChange,
  title,
  description,
  children,
}: SheetProps) {
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        // The first field takes the focus (its autoFocus), not the Cancel button.
        onOpenAutoFocus={(e) => e.preventDefault()}
        data-testid="sheet-page"
        className={cn(
          "top-[var(--app-top,0px)] left-0 h-[var(--app-height,100dvh)] max-h-none w-full max-w-none translate-x-0 translate-y-0 gap-0 border-0 p-0 sm:max-w-none",
          "flex flex-col overflow-hidden",
          "data-[state=open]:zoom-in-100 data-[state=closed]:zoom-out-100",
        )}
      >
        <header className="grid shrink-0 grid-cols-[minmax(max-content,1fr)_minmax(0,auto)_minmax(max-content,1fr)] items-center gap-2 border-b border-border px-2 pt-[env(safe-area-inset-top)]">
          <Button
            type="button"
            variant="ghost"
            className="h-11 justify-self-start px-3"
            onClick={() => onOpenChange(false)}
            data-testid="sheet-cancel"
          >
            {CHAT.cancel}
          </Button>
          <DialogTitle className="truncate text-center">{title}</DialogTitle>
          <div
            ref={setSlot}
            className="flex min-h-14 items-center justify-end"
          />
        </header>
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-4 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
          {description ? (
            <DialogDescription>{description}</DialogDescription>
          ) : null}
          <PageContext.Provider value={{ slot }}>
            {open ? children : null}
          </PageContext.Provider>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function BottomSheet({
  open,
  onOpenChange,
  title,
  description,
  children,
}: SheetProps) {
  useBottomSheet(open);
  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>{title}</DrawerTitle>
          {description ? (
            <DrawerDescription>{description}</DrawerDescription>
          ) : null}
        </DrawerHeader>
        <div className="overflow-y-auto px-4 pb-4">
          {open ? children : null}
        </div>
      </DrawerContent>
    </Drawer>
  );
}

/** `form`: the body holds a text field (see the top of this file). */
export function ResponsiveSheet({
  open,
  onOpenChange,
  title,
  description,
  form = false,
  children,
}: SheetProps & { form?: boolean }) {
  const narrow = useNarrow();
  if (narrow) {
    const Sheet = form ? Page : BottomSheet;
    return (
      <Sheet
        open={open}
        onOpenChange={onOpenChange}
        title={title}
        description={description}
      >
        {children}
      </Sheet>
    );
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent closeLabel={CHAT.close}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description ? (
            <DialogDescription>{description}</DialogDescription>
          ) : null}
        </DialogHeader>
        {open ? children : null}
      </DialogContent>
    </Dialog>
  );
}
