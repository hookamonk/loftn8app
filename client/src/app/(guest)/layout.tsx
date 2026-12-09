import { Suspense } from "react";
import { BottomNav } from "@/components/BottomNav";
import { GuestBranchGuard } from "@/components/GuestBranchGuard";

export default function GuestLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <GuestBranchGuard />
      <Suspense fallback={null}>
        {/* Top inset: clear of the iPhone status bar / notch in the installed app. */}
        <div className="pb-28 pt-[env(safe-area-inset-top)]">{children}</div>
      </Suspense>
      <BottomNav />
    </>
  );
}
