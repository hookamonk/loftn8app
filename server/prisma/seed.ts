import "dotenv/config";
import { type MenuSection, PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import { defaultMenuCategoryDefinitions } from "../src/config/menuStructure";
import { branchTables } from "../src/config/tables";
import {
	ADMIN_PASSWORD_MIN_LENGTH,
	adminPasswordFromEnv,
	upsertVenueStaffAccounts,
} from "./staffAccounts";

const prisma = new PrismaClient();

const VENUES = [
	{
		slug: "zizkov",
		name: "LOFT№8 Žižkov",
		staffPrefix: "ZIZKOV",
	},
	{
		slug: "garden",
		name: "LOFT№8 Garden",
		staffPrefix: "GARDEN",
	},
	{
		slug: "nekazanka",
		name: "LOFT№8 Nekázanka",
		staffPrefix: "NEKAZANKA",
	},
] as const;

function internalTableCode(venueSlug: string, code: string) {
	return `${venueSlug}:${String(code).trim().toUpperCase()}`;
}

async function seedVenueTables(venueId: number, venueSlug: string) {
	for (const table of branchTables(venueSlug)) {
		const publicCode = table.legacyCode ?? table.slug.toUpperCase();
		await prisma.table.upsert({
			where: { code: internalTableCode(venueSlug, publicCode) },
			update: {
				venueId,
				label: table.displayName,
				displayName: table.displayName,
				slug: table.slug,
			},
			create: {
				venueId,
				code: internalTableCode(venueSlug, publicCode),
				label: table.displayName,
				displayName: table.displayName,
				slug: table.slug,
			},
		});
	}
}

async function resolveSeedVenue(target: (typeof VENUES)[number]) {
	const candidates = Array.from(
		new Set([target.slug, ...(target.slug === "zizkov" ? ["pilot"] : [])]),
	);

	const existing = await prisma.venue.findFirst({
		where: {
			slug: { in: candidates },
		},
		orderBy: { id: "asc" },
		select: { id: true, slug: true, name: true, isActive: true },
	});

	if (existing) {
		return prisma.venue.update({
			where: { id: existing.id },
			data: {
				name: target.name,
				isActive: true,
			},
			select: { id: true, slug: true, name: true },
		});
	}

	return prisma.venue.create({
		data: {
			slug: target.slug,
			name: target.name,
			isActive: true,
		},
		select: { id: true, slug: true, name: true },
	});
}

async function seedVenueStaff(
	venueId: number,
	venueSlug: string,
	staffPrefix: string,
) {
	// Waiter, hookah, manager and the kitchen / bar / hookah-zone iPads.
	const results = await upsertVenueStaffAccounts(prisma, {
		venueId,
		venueSlug,
		envPrefix: staffPrefix,
		// `<username>_1234` only on a developer's machine, never anywhere else.
		allowDefaultPasswords: process.env.NODE_ENV === "development",
	});
	for (const r of results.filter((row) => row.status === "skipped")) {
		console.warn(`⚠️  ${venueSlug} ${r.label}: ${r.note}`);
	}
}

const ADMIN_USERNAME = process.env.STAFF_ADMIN_USERNAME || "admin";

/**
 * The seed sets up venues, tables, menu categories, staff and the admin, and
 * resets staff passwords: it is for a fresh development database only (it
 * holds no menu items — add those in the admin menu editor). Refuses
 * otherwise unless `--fresh-dev-db`.
 */
async function assertSeedAllowed() {
	if (process.argv.includes("--fresh-dev-db")) return;

	if (process.env.NODE_ENV === "production") {
		throw new Error(
			"Refusing to seed: NODE_ENV=production. The seed resets staff accounts. " +
				"Run it on a fresh development database only (add --fresh-dev-db to confirm).",
		);
	}
	const menuItems = await prisma.menuItem.count();
	if (menuItems > 0) {
		throw new Error(
			`Refusing to seed: the database already has ${menuItems} menu items (it is not a fresh database). ` +
				"Use a fresh development database, or add --fresh-dev-db to confirm.",
		);
	}
}

/** Checked before anything is written: the admin needs a real password. */
async function adminPasswordForSeed() {
	const password = adminPasswordFromEnv(); // throws when shorter than 12
	if (password) return password;

	const existing = await prisma.staffUser.findUnique({
		where: { username: ADMIN_USERNAME },
		select: { id: true },
	});
	if (!existing) {
		throw new Error(
			`STAFF_ADMIN_PASSWORD is required (at least ${ADMIN_PASSWORD_MIN_LENGTH} characters) to create the admin "${ADMIN_USERNAME}".`,
		);
	}
	return null; // the admin exists: its password stays as it is
}

async function seedAdmin(password: string | null) {
	// One global ADMIN for the business console (cross-venue statistics + the
	// menu editor). Tied to Žižkov for login — admins pick a home branch, then
	// switch venues from the in-app picker. Managers never see this console.
	// Credentials via STAFF_ADMIN_USERNAME / STAFF_ADMIN_PASSWORD (no default).
	const username = ADMIN_USERNAME;

	// Never overwrite an existing admin's password unless one was given.
	if (!password) {
		console.log(`✅ Admin account kept (password unchanged): ${username}`);
		return;
	}

	const venue = await prisma.venue.findFirst({
		where: { slug: "zizkov" },
		select: { id: true },
	});
	if (!venue) {
		console.warn("⚠️  Admin seed skipped: Žižkov venue not found");
		return;
	}

	const passwordHash = await bcrypt.hash(password, 10);
	await prisma.staffUser.upsert({
		where: { username },
		update: { role: "ADMIN" as any, venueId: venue.id, passwordHash, isActive: true },
		create: {
			role: "ADMIN" as any,
			venueId: venue.id,
			username,
			passwordHash,
			isActive: true,
		},
	});
	console.log(`✅ Admin account ready: ${username}`);
}

async function upsertCategory(
	venueId: number,
	name: string,
	sort: number,
	section: MenuSection,
) {
	const existing = await prisma.menuCategory.findFirst({
		where: { venueId, name },
	});
	if (existing) {
		return prisma.menuCategory.update({
			where: { id: existing.id },
			data: { sort, section },
		});
	}
	return prisma.menuCategory.create({ data: { venueId, name, sort, section } });
}

async function ensureVenueMenuCategories(venueId: number) {
	for (const category of defaultMenuCategoryDefinitions()) {
		await upsertCategory(venueId, category.name, category.sort, category.section);
	}
}

async function main() {
	await assertSeedAllowed();
	const adminPassword = await adminPasswordForSeed();

	// Nekázanka first, then the other venues (same order as before).
	const ordered = [
		...VENUES.filter((venue) => venue.slug === "nekazanka"),
		...VENUES.filter((venue) => venue.slug !== "nekazanka"),
	];

	for (const target of ordered) {
		const venue = await resolveSeedVenue(target);
		await seedVenueTables(venue.id, venue.slug);
		await ensureVenueMenuCategories(venue.id);
		await seedVenueStaff(venue.id, target.slug, target.staffPrefix);
	}

	await seedAdmin(adminPassword);

	console.log(
		"✅ Seed done: venues, tables, menu categories, staff. Add menu items in the admin menu editor.",
	);
}

main()
	.catch((e) => {
		console.error(e);
		process.exit(1);
	})
	.finally(async () => {
		await prisma.$disconnect();
	});
