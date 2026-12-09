"use client";

import { useEffect } from "react";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { tableEntryHref } from "@/lib/guestFlow";
import { resolveVenueSlug } from "@/lib/venue";

/** An older table link (`/<venue>/tables/<table>`): opened by the one table page, `/t/<table>?v=<venue>`. */
export default function LegacyTableEntryPage() {
  const params = useParams<{ branchSlug: string; tableSlug: string }>();
  const router = useRouter();
  const searchParams = useSearchParams();

  useEffect(() => {
    const venue = resolveVenueSlug(decodeURIComponent(params.branchSlug));
    const tableCode = decodeURIComponent(params.tableSlug);
    router.replace(venue ? tableEntryHref(tableCode, venue, searchParams.get("guest") === "1") : "/");
  }, [params.branchSlug, params.tableSlug, router, searchParams]);

  return null;
}
