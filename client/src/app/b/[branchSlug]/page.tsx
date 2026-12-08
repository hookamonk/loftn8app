"use client";

import { useEffect } from "react";
import { useParams, useRouter } from "next/navigation";
import { resolveVenueSlug, setVenueSlug } from "@/lib/venue";

export default function BranchEntryPage() {
  const params = useParams<{ branchSlug: string }>();
  const router = useRouter();

  useEffect(() => {
    const resolved = resolveVenueSlug(decodeURIComponent(params.branchSlug));
    if (!resolved) {
      router.replace("/");
      return;
    }

    setVenueSlug(resolved);
    router.replace("/auth");
  }, [params.branchSlug, router]);

  return null;
}
