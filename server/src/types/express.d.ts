import type { GuestSession, User } from "@prisma/client";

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
      /** Set by the guest /me and /session lookups: why the gsid cookie was not used. */
      __guestSessionExpired?: boolean;
      __guestSessionBranchMismatch?: boolean;
    }
  }
}

export {};  
