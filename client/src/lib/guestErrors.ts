import { ApiError } from "@/lib/api";

/** The server's stable error code of a failed request; null when there was no API answer. */
export function errorCode(err: unknown): string | null {
  return err instanceof ApiError ? err.code : null;
}

/**
 * The one place that turns a failed guest request into a sentence in the
 * guest's language. Keyed by the server's stable error code — never by its
 * (English) message, so a Czech guest never sees English text.
 */
export function guestErrorText(err: unknown, isCz: boolean): string {
  const t = (cs: string, en: string) => (isCz ? cs : en);
  const status = err instanceof ApiError ? err.status : 0;

  switch (errorCode(err)) {
    // --- table, bill, calls ---
    case "SHIFT_NOT_OPEN":
      return t(
        "Podnik zatím nepřijímá objednávky. Zkuste to prosím za chvíli.",
        "The venue isn't taking orders yet. Please try again in a moment."
      );
    case "AUTH_REQUIRED":
      return t("Přihlaste se prosím.", "Please sign in.");
    case "ORDER_NOT_READY":
      return t(
        "Objednávka se ještě připravuje. Zaplatit půjde, až bude hotová.",
        "Your order is still being prepared. You can pay once it's ready."
      );
    case "NOTHING_TO_PAY":
      return t("Není co platit — vše je uhrazeno.", "Nothing left to pay.");
    case "PAYMENT_PENDING":
      return t(
        "Účet už si vyžádal někdo jiný u stolu — obsluha je na cestě",
        "Someone at your table has already asked for the bill — the staff are on their way"
      );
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
    case "VENUE_REQUIRED":
    case "INVALID_BRANCH":
      return t("Podnik jsme nenašli. Naskenujte prosím QR kód znovu.", "Venue not found. Please scan the QR code again.");
    case "NO_GUEST_SESSION":
    case "INVALID_GUEST_SESSION":
    case "SESSION_NOT_FOUND":
    case "SESSION_INVALID":
    case "SESSION_BRANCH_MISMATCH":
      return t(
        "Návštěva u stolu skončila. Naskenujte prosím QR kód znovu.",
        "Your table visit has ended. Please scan the QR code again."
      );

    // --- sign-in, registration, account ---
    case "ACCOUNT_EXISTS":
      return t(
        "Účet s tímto e-mailem už máte. Zadejte své heslo, nebo si ho obnovte.",
        "You already have an account with this e-mail. Enter your password or reset it."
      );
    case "NO_ACCOUNT":
      return t("Účet nebyl nalezen. Zaregistrujte se.", "Account not found. Please register.");
    case "PASSWORD_INVALID":
      return t(
        "Nesprávné heslo. Zkuste to znovu, nebo si heslo obnovte.",
        "Incorrect password. Try again or reset it."
      );
    case "PASSWORD_NOT_SET":
      return t(
        "Tento účet nemá heslo. Přihlaste se přes Google nebo Apple, nebo si heslo nastavte.",
        "This account has no password. Sign in with Google or Apple, or set a password."
      );
    case "CURRENT_PASSWORD_REQUIRED":
      return t("Zadejte aktuální heslo.", "Enter your current password.");
    case "SOCIAL_CONFLICT":
      return t(
        "Tento e-mail je propojený s jiným účtem Google / Apple.",
        "This e-mail is linked to a different Google / Apple account."
      );
    case "SOCIAL_TOKEN_INVALID":
    case "SOCIAL_DISABLED":
      return t("Přihlášení se nezdařilo. Zkuste to znovu.", "Sign-in failed. Please try again.");
    case "OTP_TOO_MANY_ATTEMPTS":
      return t("Příliš mnoho pokusů. Vyžádejte si nový kód.", "Too many attempts. Request a new code.");
    case "OTP_INVALID":
      return t("Neplatný kód.", "Invalid code.");
    case "OTP_NOT_FOUND":
      return t("Kód vypršel. Vyžádejte si nový.", "The code expired. Request a new one.");
    case "EMAIL_NOT_CONFIGURED":
      return t(
        "Odesílání e-mailů zatím nefunguje. Řekněte to prosím obsluze.",
        "Email delivery isn't working. Please tell the staff."
      );
    case "EMAIL_SEND_FAILED":
      return t("Kód se nepodařilo odeslat. Zkuste to prosím znovu.", "We couldn't send the code. Please try again.");
    case "EMAIL_INVALID":
      return t("Neplatný e-mail.", "Invalid email.");
    case "EMAIL_REQUIRED":
      return t("Zadejte e-mail.", "Enter your email.");
    case "EMAIL_CHANGE_NOT_ALLOWED":
      return t("E-mail účtu nelze změnit.", "The account e-mail can't be changed.");
    case "PHONE_IN_USE":
      return t("Toto číslo už používá jiný účet.", "This phone is already used by another account.");
    case "CONSENT_REQUIRED":
      return t("Musíte souhlasit se zpracováním údajů.", "You must agree to data processing.");
    case "NAME_REQUIRED":
      return t("Zadejte jméno.", "Enter your name.");
    case "VALIDATION_ERROR":
      return t("Zkontrolujte zadané údaje.", "Please check the details you entered.");

    // --- anything ---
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
