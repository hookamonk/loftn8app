import type { NextFunction, Request, Response } from "express";
import type { ZodType } from "zod";

/** Validate (and replace) the JSON body. Query / params are parsed in the handlers. */
export function validate(schema: ZodType) {
	return (req: Request, res: Response, next: NextFunction) => {
		const parsed = schema.safeParse(req.body);
		if (!parsed.success) {
			return res.status(400).json({
				error: "VALIDATION_ERROR",
				message: "Invalid request",
				issues: parsed.error.issues,
			});
		}
		req.body = parsed.data;
		next();
	};
}
