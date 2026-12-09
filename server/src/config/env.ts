import "dotenv/config";
import { z } from "zod";

const EnvSchema = z.object({
	// Safe by default: a deploy that forgets NODE_ENV still gets secure cookies
	// and never exposes dev OTP codes. Local dev sets NODE_ENV=development.
	NODE_ENV: z
		.enum(["development", "test", "production"])
		.default("production"),
	PORT: z.coerce.number().default(4000),
	FRONTEND_ORIGIN: z.string().default("http://localhost:3000"),

	DATABASE_URL: z.string().min(1),

	JWT_GUEST_SESSION_SECRET: z.string().min(20),
	JWT_USER_SECRET: z.string().min(20),
	JWT_STAFF_SECRET: z.string().min(20),
	// A guest who paid their whole bill during the visit is taken off the
	// table this many minutes after their last order, call or payment.
	GUEST_SESSION_AUTO_END_AFTER_PAYMENT_MINUTES: z.coerce
		.number()
		.int()
		.positive()
		.default(5),

	COOKIE_DOMAIN: z.string().optional(),

	// Allow *.vercel.app preview origins (CORS with credentials) — opt-in only.
	ALLOW_VERCEL_PREVIEWS: z
		.string()
		.optional()
		.transform((value) => String(value ?? "").trim().toLowerCase() === "true"),

	SMTP_HOST: z.string().optional(),
	SMTP_PORT: z.coerce.number().optional(),
	SMTP_SECURE: z
		.union([z.string(), z.boolean()])
		.optional()
		.transform((value) => {
			if (typeof value === "boolean") return value;
			if (typeof value === "string") return value === "true" || value === "1";
			return undefined;
		}),
	SMTP_USER: z.string().optional(),
	SMTP_PASS: z.string().optional(),
	SMTP_FROM_EMAIL: z.string().optional(),
	SMTP_FROM_NAME: z.string().optional(),

	// A kitchen ticket nobody has accepted re-alerts the kitchen (and the
	// manager) every this many minutes until someone taps «Принять».
	TICKET_REMINDER_MINUTES: z.coerce.number().positive().default(2),

	// "Sign in with Google": the OAuth Web client ID from Google Cloud Console.
	// "Sign in with Apple": the Services ID from the Apple Developer account.
	// Each button appears in the guest app only when its ID is set.
	GOOGLE_CLIENT_ID: z.string().trim().optional().or(z.literal("")),
	APPLE_CLIENT_ID: z.string().trim().optional().or(z.literal("")),
	// Key sets the sign-in tokens are checked against. Only overridden in tests.
	GOOGLE_JWKS_URL: z.string().url().default("https://www.googleapis.com/oauth2/v3/certs"),
	APPLE_JWKS_URL: z.string().url().default("https://appleid.apple.com/auth/keys"),

	// Web push (staff and guest notifications).
	VAPID_SUBJECT: z.string().optional(),
	VAPID_PUBLIC_KEY: z.string().optional(),
	VAPID_PRIVATE_KEY: z.string().optional(),
});

export const env = EnvSchema.parse(process.env);
