import { ApiError } from "@/lib/api";

/**
 * One place that turns a failed guest request into a sentence in the guest's
 * language. Keyed by the server's stable error code — never by its (English)
 * message, so a Czech guest never sees English text.
 */
export function guestErrorText(err: unknown, isCz: boolean): string {
  const t = (cs: string, en: string) => (isCz ? cs : en);
  const code = err instanceof ApiError ? err.code : null;
  const status = err instanceof ApiError ? err.status : 0;

  switch (code) {
    case "SHIFT_NOT_OPEN":
      return t(
        "Podnik zatím nepřijímá objednávky. Zkuste to prosím za chvíli.",
        "The venue isn't taking orders yet. Please try again in a moment."
      );
    case "AUTH_REQUIRED":
    case "USER_AUTH_REQUIRED":
      return t("Přihlaste se prosím.", "Please sign in.");
    case "ORDER_NOT_READY":
      return t(
        "Objednávka se ještě připravuje. Zaplatit půjde, až bude hotová.",
        "Your order is still being prepared. You can pay once it's ready."
      );
    case "NOTHING_TO_PAY":
      return t("Není co platit — vše je uhrazeno.", "Nothing left to pay.");
    case "PAYMENT_NOT_PENDING":
    case "NO_PENDING_PAYMENT":
      return t("Tato platba už je vyřízená.", "This payment has already been handled.");
    case "ITEM_ALREADY_PAID":
      return t(
        "Některá položka už je zaplacená. Vyberte prosím znovu.",
        "Some of the items are already paid. Please choose again."
      );
    case "ITEM_NOT_PAYABLE":
    case "ITEM_QTY_INVALID":
    case "EMPTY_PAYMENT_SELECTION":
      return t(
        "Účet se mezitím změnil. Vyberte prosím položky znovu.",
        "The bill has changed. Please choose the items again."
      );
    case "TABLE_NOT_FOUND":
      return t("Stůl jsme nenašli. Naskenujte prosím QR kód znovu.", "Table not found. Please scan the QR code again.");
    case "VENUE_NOT_FOUND":
    case "INVALID_BRANCH":
      return t("Podnik jsme nenašli. Naskenujte prosím QR kód znovu.", "Venue not found. Please scan the QR code again.");
    case "NO_GUEST_SESSION":
    case "INVALID_GUEST_SESSION":
    case "SESSION_NOT_FOUND":
    case "SESSION_ENDED":
    case "SESSION_INVALID":
    case "SESSION_BRANCH_MISMATCH":
      return t(
        "Návštěva u stolu skončila. Naskenujte prosím QR kód znovu.",
        "Your table visit has ended. Please scan the QR code again."
      );
    case "EMAIL_CHANGE_NOT_ALLOWED":
      return t("E-mail účtu nelze změnit.", "The account e-mail can't be changed.");
    case "RATE_LIMITED":
      return t(
        "Příliš mnoho pokusů. Zkuste to prosím za pár minut.",
        "Too many attempts. Please try again in a few minutes."
      );
    case "TIMEOUT":
    case "NETWORK_ERROR":
      return t("Nepodařilo se spojit se serverem. Zkuste to znovu.", "Couldn't reach the server. Please try again.");
  }

  // No answer at all (offline, cut off) or the server is down / waking up.
  if (!(err instanceof ApiError) || status === 0 || status >= 500) {
    return t("Nepodařilo se spojit se serverem. Zkuste to znovu.", "Couldn't reach the server. Please try again.");
  }

  return t("Něco se pokazilo. Zkuste to znovu.", "Something went wrong. Please try again.");
}
