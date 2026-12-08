"use client";

import { useEffect } from "react";
import { useParams, useRouter } from "next/navigation";
import { resolveVenueSlug, setVenueSlug } from "@/lib/venue";

export default function BranchTableEntryPage() {
  const params = useParams<{ branchSlug: string; tableCode: string }>();
  const router = useRouter();

  useEffect(() => {
    const tableCode = decodeURIComponent(params.tableCode);
    const resolved = resolveVenueSlug(decodeURIComponent(params.branchSlug));

    if (!resolved) {
      router.replace("/");
      return;
    }

    // The venue printed in the QR is the only truth: store it at once and
    // hand it to the table page in the link, so nothing remembered on the
    // phone (an older visit to another venue) can replace it.
    setVenueSlug(resolved);
    router.replace(`/t/${encodeURIComponent(tableCode)}?v=${encodeURIComponent(resolved)}`);
  }, [params.branchSlug, params.tableCode, router]);

  return null;
}
