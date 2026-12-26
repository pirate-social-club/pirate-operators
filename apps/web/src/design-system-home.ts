// Wave-1 design-system surface used by the live entry and Home feed.
// Off-Home primitives stay in design-system.ts so they load only with the
// lazy pages that render them.
export { Button, buttonVariants } from "@/components/actions/button/button";
export { IconButton } from "@/components/actions/icon-button/icon-button";

export { Avatar } from "@/components/data-display/avatar/avatar";
export { Type } from "@/components/data-display/type/type";

export {
  IconArrowLeft,
  IconBell,
  IconBroadcast,
  IconChatCircleDots,
  IconCheck,
  IconDotsThree,
  IconGearSix,
  IconGift,
  IconHouse,
  IconList,
  IconMicrophoneStage,
  IconMusicNote,
  IconPlaylist,
  IconShareNetwork,
  IconUploadSimple,
  IconVideoCamera,
  IconWallet,
  IconWarningCircle,
  IconX,
} from "@/components/media/icons";
import { IconPlay as KitIconPlay } from "@/components/media/icons";
import { filledByDefault } from "./ui/icon-play.tsx";
export const IconPlay = /*#__PURE__*/ filledByDefault(KitIconPlay);

export { Skeleton } from "@/components/feedback/skeleton/skeleton";
export { Spinner } from "@/components/feedback/spinner/spinner";
export {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/overlays/dropdown-menu/dropdown-menu";
export {
  Modal,
  ModalContent,
  ModalDescription,
  ModalFooter,
  ModalHeader,
  ModalTitle,
} from "@/patterns/overlays/modal/modal";
export {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/overlays/sheet/sheet";
export { Toaster, toast } from "@/components/overlays/toast/toast";

export { MediaMore } from "@/patterns/engagement/vertical-feed/media-more";
export {
  VerticalFeed,
  type VerticalFeedPlaceholderContext,
} from "@/patterns/engagement/vertical-feed/vertical-feed";
export { AppHeader } from "@/patterns/navigation/app-header/app-header";
export { CommunityAvatar } from "@/patterns/engagement/community-avatar/community-avatar";
export { MobilePageHeader } from "@/patterns/navigation/mobile-page-header/mobile-page-header";

export { cn } from "@/lib/cn";
export { createMediaQuery } from "@/lib/media-query";
