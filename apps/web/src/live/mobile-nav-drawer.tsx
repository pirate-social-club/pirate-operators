import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "../design-system.ts";
import {
  NavigationDrawer,
  type NavigationDrawerProps,
} from "../shell/reference/navigation-drawer.tsx";

export interface MobileNavDrawerProps extends NavigationDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onCloseAutoFocus: (event: Event) => void;
}

export function MobileNavDrawer(props: MobileNavDrawerProps) {
  return (
    <Sheet open={props.open} onOpenChange={props.onOpenChange}>
      <SheetContent
        side="left"
        onCloseAutoFocus={props.onCloseAutoFocus}
        class="flex h-dvh w-80 max-w-[85vw] flex-col gap-0 bg-sidebar p-0 text-sidebar-foreground md:hidden"
        aria-label="Navigation"
      >
        <SheetHeader class="sr-only">
          <SheetTitle>Navigation</SheetTitle>
        </SheetHeader>
        <NavigationDrawer
          communities={props.communities}
          storeComingSoon={props.storeComingSoon}
          scope={props.scope}
          currentPath={props.currentPath}
          onNavigate={props.onNavigate}
        />
      </SheetContent>
    </Sheet>
  );
}
