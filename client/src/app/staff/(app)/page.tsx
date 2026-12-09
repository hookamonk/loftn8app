"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { homeForRole } from "@/lib/staffRoles";
import { useStaffSession } from "@/providers/staffSession";

/** The app opens here: straight on to this account's first screen. */
export default function StaffIndex() {
  const router = useRouter();
  const { staff } = useStaffSession();

  useEffect(() => {
    if (staff) router.replace(homeForRole(staff.role));
  }, [staff, router]);

  return null;
}
