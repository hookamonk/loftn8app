"use client";

import { useEffect } from "react";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { tableEntryHref } from "@/lib/guestFlow";
import { resolveVenueSlug } from "@/lib/venue";

/** The table QR (`/b/<venue>/t/<table>`): opened by the one table page, `/t/<table>?v=<venue>`. */
export default function BranchTableEntryPage() {
  const params = useParams<{ branchSlug: string; tableCode: string }>();
  const router = useRouter();
  const searchParams = useSearchParams();

  useEffect(() => {
    const venue = resolveVenueSlug(decodeURIComponent(params.branchSlug));
    const tableCode = decodeURIComponent(params.tableCode);
    router.replace(venue ? tableEntryHref(tableCode, venue, searchParams.get("guest") === "1") : "/");
  }, [params.branchSlug, params.tableCode, router, searchParams]);

  return null;
}
