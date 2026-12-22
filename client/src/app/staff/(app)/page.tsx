"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { startPathFor } from "@/lib/staffStart";
import { useStaffSession } from "@/providers/staffSession";

/**
 * The app opens here: straight on to this account's first screen — for the
 * floor «Смена» while no shift is open, «Столы» once it is (staffStart).
 */
export default function StaffIndex() {
  const router = useRouter();
  const { staff } = useStaffSession();

  const role = staff?.role;
  useEffect(() => {
    if (!role) return;
    let active = true;
    void startPathFor(role).then((path) => {
      if (active) router.replace(path);
    });
    return () => {
      active = false;
    };
  }, [role, router]);

  return null;
}
