import "../src/load-env";
import bcrypt from "bcryptjs";
import { PrismaClient, Role } from "@prisma/client";

const prisma = new PrismaClient();

async function main() {
  const adminEmail = process.env.SEED_ADMIN_EMAIL?.trim().toLowerCase();
  const adminPassword = process.env.SEED_ADMIN_PASSWORD;
  const driverEmail = process.env.SEED_DRIVER_EMAIL?.trim().toLowerCase();
  const driverPassword = process.env.SEED_DRIVER_PASSWORD;
  if (!adminEmail || !adminPassword || !driverEmail || !driverPassword) {
    throw new Error("Set SEED_ADMIN_EMAIL/PASSWORD and SEED_DRIVER_EMAIL/PASSWORD before seeding.");
  }
  if (adminPassword.length < 12 || driverPassword.length < 12) {
    throw new Error("Seed passwords must contain at least 12 characters.");
  }
  if (Buffer.byteLength(adminPassword, "utf8") > 72 || Buffer.byteLength(driverPassword, "utf8") > 72) {
    throw new Error("Seed passwords must be at most 72 UTF-8 bytes for bcrypt.");
  }
  if (adminEmail === driverEmail) {
    throw new Error("SEED_ADMIN_EMAIL and SEED_DRIVER_EMAIL must be different.");
  }

  for (const [email, password, name, role] of [
    [adminEmail, adminPassword, "مدير النظام", Role.ADMIN],
    [driverEmail, driverPassword, "مندوب تجريبي", Role.DRIVER]
  ] as const) {
    await prisma.user.upsert({
      where: { email },
      create: { email, passwordHash: await bcrypt.hash(password, 12), name, role },
      update: { name, role, active: true }
    });
  }

  for (const [key, value] of [
    ["storeName", "بقالة الحي"],
    ["currency", "ر.س"],
    ["deliveryFee", "10"],
    ["quoteValidityHours", "24"],
    ["logoUrl", ""],
    ["customerAppName", "بقالة الحي"],
    ["driverAppName", "مندوب بقالة الحي"],
    ["customerAppIcon", ""],
    ["driverAppIcon", ""]
  ]) {
    await prisma.setting.upsert({ where: { key }, create: { key, value }, update: {} });
  }
}

main()
  .then(() => console.log("Seed completed."))
  .catch((error) => {
    console.error("Seed failed.", error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
