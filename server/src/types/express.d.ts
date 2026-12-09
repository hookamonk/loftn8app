import type { GuestSession, StaffRole, User } from "@prisma/client";

type RequestGuestSession = Pick<
  GuestSession,
  "id" | "tableId" | "userId" | "shiftId" | "startedAt" | "endedAt"
> & {
  table: {
    id: number;
    code: string;
    label: string | null;
    displayName: string | null;
    slug: string | null;
    venueId: number;
    venue?: {
      slug: string;
      name: string;
    };
  };
};

declare global {
  namespace Express {
    interface Request {
      guestSession?: RequestGuestSession;
      user?: User;
      /** Set by requireStaffAuth (role and venue read from the database). */
      staff?: { staffId: string; venueId: number; role: StaffRole };
    }
  }
}

export {};
