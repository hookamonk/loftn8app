import type { NextFunction, Request, Response } from "express";
import { ZodError } from "zod";
import { HttpError } from "../utils/httpError";

export function errorHandler(
	err: unknown,
	_req: Request,
	res: Response,
	next: NextFunction,
) {
	// A stream (SSE) that already started can't get a JSON error any more.
	if (res.headersSent) return next(err);

	if (err instanceof HttpError) {
		return res
			.status(err.status)
			.json({ error: err.code, message: err.message });
	}

	// A request that doesn't match its schema (query, params) is the caller's
	// mistake, not a crash.
	if (err instanceof ZodError) {
		return res.status(400).json({ error: "INVALID_INPUT", message: err.issues[0]?.message ?? "Invalid input" });
	}

	// Client errors raised by Express / body-parser (malformed JSON
	// `entity.parse.failed`, 413 `entity.too.large`…) are the caller's fault,
	// not a server crash: answer their own status instead of a 500.
	const clientError = err as { status?: unknown; type?: unknown; message?: unknown; expose?: unknown };
	if (typeof clientError?.status === "number" && clientError.status >= 400 && clientError.status < 500) {
		return res.status(clientError.status).json({
			error: typeof clientError.type === "string" ? clientError.type : "BAD_REQUEST",
			message:
				clientError.expose !== false && typeof clientError.message === "string"
					? clientError.message
					: "Bad request",
		});
	}

	console.error("Unhandled error:", err);
	return res
		.status(500)
		.json({ error: "INTERNAL_SERVER_ERROR", message: "Something went wrong" });
}

/** Unknown route: JSON like every other answer, not Express's HTML page. */
export function notFoundHandler(_req: Request, res: Response) {
	res.status(404).json({ error: "NOT_FOUND", message: "Not found" });
}
