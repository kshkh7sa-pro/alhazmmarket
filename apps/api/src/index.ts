import "./load-env";
import crypto from "node:crypto";
import path from "node:path";
import fs from "node:fs";
import express, { NextFunction, Request, Response } from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { z, ZodError } from "zod";
import { Prisma, PrismaClient, Role, OrderStatus } from "@prisma/client";

const prisma = new PrismaClient();
const app = express();
const port = Number(process.env.PORT || 3000);
const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret || jwtSecret.length < 32) {
  throw new Error("JWT_SECRET must be set and at least 32 characters long.");
}
const durationMatch = (process.env.JWT_EXPIRES_IN || "12h").match(/^(\d+)(s|m|h|d)$/);
if (!durationMatch) throw new Error("JWT_EXPIRES_IN must be a duration such as 30m, 12h, or 7d.");
const jwtExpiresIn = Number(durationMatch[1]) * ({ s: 1, m: 60, h: 3600, d: 86400 } as const)[durationMatch[2] as "s" | "m" | "h" | "d"];
if (!Number.isSafeInteger(jwtExpiresIn) || jwtExpiresIn < 1 || jwtExpiresIn > 31_536_000) {
  throw new Error("JWT_EXPIRES_IN must be between 1 second and 365 days.");
}

app.disable("x-powered-by");
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors({ origin: process.env.NODE_ENV === "production" ? false : true }));
app.use(express.json({ limit: "3mb" }));
app.use("/api", rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: true, legacyHeaders: false }));

type AuthenticatedRequest = Request & { user?: { id: string; role: Role; name: string } };
type AsyncHandler = (req: AuthenticatedRequest, res: Response, next: NextFunction) => Promise<unknown>;
const route = (handler: AsyncHandler) => (req: Request, res: Response, next: NextFunction) =>
  Promise.resolve(handler(req as AuthenticatedRequest, res, next)).catch(next);

function authenticate(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, "");
  if (!token) return res.status(401).json({ error: "يلزم تسجيل الدخول." });
  try {
    const payload = jwt.verify(token, jwtSecret!) as { sub: string; role: Role; name: string };
    req.user = { id: payload.sub, role: payload.role, name: payload.name };
    next();
  } catch {
    res.status(401).json({ error: "جلسة الدخول غير صالحة." });
  }
}

function allow(...roles: Role[]) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (!req.user || !roles.includes(req.user.role)) return res.status(403).json({ error: "لا تملك صلاحية هذا الإجراء." });
    next();
  };
}

function tokenDigest(token: string) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function routeParam(req: Request, name: string) {
  const value = req.params[name];
  return Array.isArray(value) ? value[0] || "" : value || "";
}

function isValidTrackingToken(received: string, storedHash: string) {
  if (received.length !== 43) return false;
  const receivedHash = Buffer.from(tokenDigest(received), "hex");
  const expectedHash = Buffer.from(storedHash, "hex");
  return receivedHash.length === expectedHash.length && crypto.timingSafeEqual(receivedHash, expectedHash);
}

const orderSelect = {
  id: true,
  customerName: true,
  customerPhone: true,
  rawText: true,
  address: true,
  latitude: true,
  longitude: true,
  notes: true,
  status: true,
  items: { orderBy: { sortOrder: "asc" as const } },
  deliveryFee: true,
  total: true,
  quoteExpiresAt: true,
  customerChangeNote: true,
  assignedDriverId: true,
  assignedDriver: { select: { id: true, name: true } },
  collectionMethod: true,
  collectedAmount: true,
  createdAt: true,
  updatedAt: true,
  events: { orderBy: { createdAt: "asc" as const } },
  photos: { select: { id: true, caption: true, contentType: true, createdAt: true }, orderBy: { createdAt: "asc" as const } }
};

async function addEvent(orderId: string, status: OrderStatus, message?: string, tx: Prisma.TransactionClient = prisma) {
  await tx.orderEvent.create({ data: { orderId, status, message } });
}

const loginSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(1).max(72).refine((value) => Buffer.byteLength(value, "utf8") <= 72, "كلمة المرور طويلة جداً.")
});
app.post("/api/auth/login", rateLimit({ windowMs: 15 * 60_000, limit: 10, standardHeaders: true, legacyHeaders: false }), route(async (req, res) => {
  const input = loginSchema.parse(req.body);
  const user = await prisma.user.findUnique({ where: { email: input.email.toLowerCase() } });
  if (!user || !user.active || !(await bcrypt.compare(input.password, user.passwordHash))) {
    return res.status(401).json({ error: "البريد أو كلمة المرور غير صحيحة." });
  }
  const token = jwt.sign({ role: user.role, name: user.name }, jwtSecret!, {
    subject: user.id,
    expiresIn: jwtExpiresIn
  });
  res.json({ token, user: { id: user.id, name: user.name, email: user.email, role: user.role } });
}));

app.get("/api/health", route(async (_req, res) => {
  await prisma.$queryRaw`SELECT 1`;
  res.json({ status: "ok" });
}));

const createOrderSchema = z.object({
  customerName: z.string().trim().min(2).max(100),
  customerPhone: z.string().trim().min(5).max(40),
  rawText: z.string().trim().max(5000).default(""),
  address: z.string().trim().max(500).default(""),
  latitude: z.number().finite().min(-90).max(90).optional(),
  longitude: z.number().finite().min(-180).max(180).optional(),
  notes: z.string().trim().max(1000).optional(),
  photos: z.array(z.object({
    caption: z.string().trim().max(160).default("صنف مرفق بالصورة"),
    dataUrl: z.string().max(700_000).regex(/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/i)
  })).max(3).default([])
}).superRefine((input, ctx) => {
  if (!input.rawText && input.photos.length === 0) {
    ctx.addIssue({ code: "custom", path: ["rawText"], message: "أدخل الطلب أو أرفق صورة منتج." });
  }
  if ((input.latitude === undefined) !== (input.longitude === undefined)) {
    ctx.addIssue({ code: "custom", path: ["latitude"], message: "يجب إرسال إحداثيي الموقع معاً." });
  }
  if (!input.address && input.latitude === undefined) {
    ctx.addIssue({ code: "custom", path: ["address"], message: "أدخل العنوان أو حدد الموقع على الخريطة." });
  }
  const totalBytes = input.photos.reduce((sum, photo) => sum + Buffer.byteLength(photo.dataUrl.split(",")[1], "base64"), 0);
  if (totalBytes > 1_500_000) {
    ctx.addIssue({ code: "custom", path: ["photos"], message: "الحجم الإجمالي للصور كبير جداً." });
  }
});

function decodeImageData(dataUrl: string) {
  const match = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(dataUrl);
  if (!match) return null;
  const bytes = Buffer.from(match[2], "base64");
  const mimeType = `image/${match[1].toLowerCase()}`;
  const valid = mimeType === "image/jpeg" ? bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
    : mimeType === "image/png" ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      : bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
  return valid ? { bytes, mimeType } : null;
}

app.get("/api/settings/public", route(async (_req, res) => {
  const rows = await prisma.setting.findMany({
    where: { key: { in: ["storeName", "currency", "logoUrl"] } }
  });
  res.json({
    settings: {
      storeName: rows.find((row) => row.key === "storeName")?.value || "بقالة الحي",
      currency: rows.find((row) => row.key === "currency")?.value || "ر.س",
      logoUrl: rows.find((row) => row.key === "logoUrl")?.value || ""
    }
  });
}));

const appTargetSchema = z.enum(["customer", "driver", "admin"]);
app.get("/api/apps/manifest/:target", route(async (req, res) => {
  const parsedTarget = appTargetSchema.safeParse(routeParam(req, "target"));
  if (!parsedTarget.success) return res.status(404).json({ error: "تطبيق الويب غير موجود." });
  const target = parsedTarget.data;
  const keys = ["storeName", target === "customer" ? "customerAppName" : target === "driver" ? "driverAppName" : "storeName",
    target === "customer" ? "customerAppIcon" : target === "driver" ? "driverAppIcon" : "logoUrl"];
  const settings = await prisma.setting.findMany({ where: { key: { in: keys } } });
  const values = Object.fromEntries(settings.map(({ key, value }) => [key, value]));
  const appName = target === "admin"
    ? `${values.storeName || "بقالة الحي"} - الإدارة`
    : values[keys[1]] || (target === "customer" ? "بقالة الحي" : "مندوب بقالة الحي");
  const icon = values[keys[2]] || "";
  const image = icon.startsWith("data:image/") ? decodeImageData(icon) : null;
  const defaultIcon = `/icons/${target}`;
  const manifest = {
    id: `/${target === "customer" ? "c" : target}`,
    name: appName,
    short_name: appName.slice(0, 20),
    start_url: target === "customer" ? "/c" : `/${target}`,
    scope: "/",
    display: "standalone",
    orientation: "portrait",
    theme_color: target === "driver" ? "#24659a" : target === "admin" ? "#6752a2" : "#167c61",
    background_color: "#f7f8f5",
    icons: image
      ? [192, 512].map((size) => ({ src: `/api/apps/icon/${target}`, sizes: `${size}x${size}`, type: image.mimeType, purpose: "any" }))
      : [192, 512].map((size) => ({ src: `${defaultIcon}-${size}.png`, sizes: `${size}x${size}`, type: "image/png", purpose: "any" }))
  };
  res.setHeader("Cache-Control", "public, max-age=60");
  res.json(manifest);
}));

app.get("/api/apps/icon/:target", route(async (req, res) => {
  const parsedTarget = appTargetSchema.safeParse(routeParam(req, "target"));
  if (!parsedTarget.success) return res.status(404).json({ error: "أيقونة التطبيق غير موجودة." });
  const target = parsedTarget.data;
  const key = target === "customer" ? "customerAppIcon" : target === "driver" ? "driverAppIcon" : "logoUrl";
  const setting = await prisma.setting.findUnique({ where: { key } });
  const image = setting?.value.startsWith("data:image/") ? decodeImageData(setting.value) : null;
  if (!image) return res.redirect(302, `/icons/${target}-512.png`);
  res.setHeader("Content-Type", image.mimeType);
  res.setHeader("Cache-Control", "public, max-age=300");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.send(image.bytes);
}));

app.post("/api/orders", rateLimit({
  windowMs: 15 * 60_000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => res.status(429).json({ error: "تم تجاوز عدد الطلبات المسموح مؤقتاً. حاول بعد قليل." })
}), route(async (req, res) => {
  const input = createOrderSchema.parse(req.body);
  const photos = input.photos.map((photo) => ({ ...photo, image: decodeImageData(photo.dataUrl) }));
  if (photos.some((photo) => !photo.image)) return res.status(400).json({ error: "إحدى الصور المرفقة ليست صورة صالحة." });
  const trackingToken = crypto.randomBytes(32).toString("base64url");
  const { photos: _photos, ...orderInput } = input;
  const order = await prisma.order.create({
    data: {
      ...orderInput,
      rawText: input.rawText || (photos.length ? "منتج/منتجات مرفقة بالصور" : ""),
      address: input.address || "موقع محدد على الخريطة",
      trackingTokenHash: tokenDigest(trackingToken),
      photos: { create: photos.map((photo) => ({
        caption: photo.caption,
        contentType: photo.image!.mimeType,
        bytes: photo.image!.bytes
      })) },
      events: { create: { status: "SUBMITTED", message: "تم استلام الطلب." } }
    },
    select: orderSelect
  });
  res.status(201).json({ order, trackingToken });
}));

app.get("/api/orders/:id/track", route(async (req, res) => {
  const token = typeof req.query.token === "string" ? req.query.token : "";
  const found = await prisma.order.findUnique({ where: { id: routeParam(req, "id") } });
  if (!found || !isValidTrackingToken(token, found.trackingTokenHash)) {
    return res.status(404).json({ error: "تعذر العثور على الطلب." });
  }
  const order = await prisma.order.findUnique({
    where: { id: found.id },
    select: {
      id: true, customerName: true, rawText: true, address: true, notes: true,
      latitude: true, longitude: true,
      status: true, items: true, deliveryFee: true, total: true, quoteExpiresAt: true,
      customerChangeNote: true, collectionMethod: true, collectedAmount: true,
      createdAt: true, updatedAt: true, events: { orderBy: { createdAt: "asc" } },
      photos: { select: { id: true, caption: true, contentType: true, createdAt: true }, orderBy: { createdAt: "asc" } },
      assignedDriver: { select: { name: true } }
    }
  });
  res.json({ order });
}));

const customerActionSchema = z.object({
  action: z.enum(["approve", "change", "cancel"]),
  note: z.string().trim().max(500).optional()
});
app.post("/api/orders/:id/customer-action", route(async (req, res) => {
  const input = customerActionSchema.parse(req.body);
  const token = req.headers["x-tracking-token"];
  const found = await prisma.order.findUnique({ where: { id: routeParam(req, "id") } });
  if (!found || typeof token !== "string" || !isValidTrackingToken(token, found.trackingTokenHash)) {
    return res.status(404).json({ error: "تعذر العثور على الطلب." });
  }
  if (found.status !== "PRICED_PENDING_APPROVAL") {
    return res.status(409).json({ error: "هذا الطلب لا ينتظر موافقة العميل." });
  }
  if (input.action !== "cancel" && found.quoteExpiresAt && found.quoteExpiresAt <= new Date()) {
    return res.status(409).json({ error: "انتهت صلاحية التسعير. اطلب من المستلم تحديث الأسعار أولاً." });
  }
  const status: OrderStatus = input.action === "approve" ? "APPROVED_PREPARING" : input.action === "cancel" ? "CANCELLED" : "SUBMITTED";
  const message = input.action === "change" ? `طلب العميل تعديلاً: ${input.note || "يرجى التواصل معه."}` :
    input.action === "approve" ? "وافق العميل على التسعير وبدأ التجهيز." : "ألغى العميل الطلب.";
  const order = await prisma.$transaction(async (tx) => {
    const updated = await tx.order.update({
      where: { id: found.id },
      data: { status, customerChangeNote: input.action === "change" ? input.note || "طلب تعديل التسعير" : null },
      select: orderSelect
    });
    await addEvent(found.id, status, message, tx);
    return updated;
  });
  res.json({ order });
}));

app.get("/api/orders", authenticate, route(async (req, res) => {
  const user = (req as AuthenticatedRequest).user!;
  const where = user.role === Role.DRIVER ? { assignedDriverId: user.id } : {};
  const orders = await prisma.order.findMany({ where, select: orderSelect, orderBy: { createdAt: "desc" }, take: 100 });
  res.json({ orders });
}));

app.get("/api/orders/:id/photos/:photoId", authenticate, allow(Role.ADMIN, Role.RECEIVER, Role.DRIVER), route(async (req, res) => {
  const user = (req as AuthenticatedRequest).user!;
  const photo = await prisma.orderPhoto.findFirst({
    where: {
      id: routeParam(req, "photoId"),
      orderId: routeParam(req, "id"),
      ...(user.role === Role.DRIVER ? { order: { assignedDriverId: user.id } } : {})
    },
    select: { bytes: true, contentType: true }
  });
  if (!photo) return res.status(404).json({ error: "الصورة غير متاحة لهذا الحساب." });
  res.setHeader("Content-Type", photo.contentType);
  res.setHeader("Content-Disposition", "inline");
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.send(photo.bytes);
}));

const priceSchema = z.object({
  items: z.array(z.object({
    name: z.string().trim().min(1).max(160),
    quantity: z.string().trim().min(1).max(60),
    unitPrice: z.number().finite().min(0).max(1000000)
  })).min(1).max(100),
  deliveryFee: z.number().finite().min(0).max(1000000),
  quoteValidityHours: z.number().int().min(1).max(168).optional()
});
app.put("/api/orders/:id/price", authenticate, allow(Role.ADMIN, Role.RECEIVER), route(async (req, res) => {
  const input = priceSchema.parse(req.body);
  const existing = await prisma.order.findUnique({ where: { id: routeParam(req, "id") } });
  if (!existing || !["SUBMITTED", "PRICED_PENDING_APPROVAL"].includes(existing.status)) {
    return res.status(409).json({ error: "لا يمكن تسعير هذا الطلب في حالته الحالية." });
  }
  const items = input.items.map((item, index) => {
    const quantityValue = Number.parseFloat(item.quantity.replace(",", "."));
    const unitPrice = Number(item.unitPrice.toFixed(2));
    return {
      name: item.name,
      quantity: item.quantity,
      unitPrice,
      lineTotal: Number((unitPrice * quantityValue).toFixed(2)),
      sortOrder: index,
      quantityValue
    };
  });
  if (items.some((item) => !Number.isFinite(item.quantityValue) || item.quantityValue <= 0 || item.quantityValue > 100_000 || !Number.isFinite(item.lineTotal) || item.lineTotal > 99_999_999.99)) {
    return res.status(400).json({ error: "تعذر احتساب إجمالي أحد البنود؛ راجع الكمية." });
  }
  const itemsTotal = items.reduce((sum, item) => sum + item.lineTotal, 0);
  const deliveryFee = Number(input.deliveryFee.toFixed(2));
  const total = Number((itemsTotal + deliveryFee).toFixed(2));
  if (!Number.isFinite(total) || total > 99_999_999.99) return res.status(400).json({ error: "إجمالي الطلب يتجاوز الحد المسموح." });
  const order = await prisma.$transaction(async (tx) => {
    await tx.orderItem.deleteMany({ where: { orderId: existing.id } });
    const updated = await tx.order.update({
      where: { id: existing.id },
      data: {
        status: "PRICED_PENDING_APPROVAL",
        deliveryFee,
        total,
        quoteExpiresAt: new Date(Date.now() + (input.quoteValidityHours || 24) * 3_600_000),
        customerChangeNote: null,
        items: { create: items.map(({ quantityValue: _quantityValue, ...item }) => item) }
      },
      select: orderSelect
    });
    await addEvent(existing.id, "PRICED_PENDING_APPROVAL", "تم إرسال التسعير إلى العميل.", tx);
    return updated;
  });
  res.json({ order });
}));

const assignSchema = z.object({ driverId: z.string().min(1) });
app.post("/api/orders/:id/assign", authenticate, allow(Role.ADMIN, Role.RECEIVER), route(async (req, res) => {
  const { driverId } = assignSchema.parse(req.body);
  const driver = await prisma.user.findFirst({ where: { id: driverId, role: Role.DRIVER, active: true } });
  const existing = await prisma.order.findUnique({ where: { id: routeParam(req, "id") } });
  if (!driver) return res.status(404).json({ error: "المندوب غير موجود أو غير نشط." });
  if (!existing || existing.status !== "APPROVED_PREPARING") return res.status(409).json({ error: "يجب أن يكون الطلب موافقاً عليه وقيد التجهيز." });
  const order = await prisma.$transaction(async (tx) => {
    const updated = await tx.order.update({
      where: { id: existing.id },
      data: { assignedDriverId: driver.id, status: "OUT_FOR_DELIVERY" },
      select: orderSelect
    });
    await addEvent(existing.id, "OUT_FOR_DELIVERY", `تم إسناد الطلب إلى ${driver.name}.`, tx);
    return updated;
  });
  res.json({ order });
}));

app.post("/api/orders/:id/reject", authenticate, allow(Role.ADMIN, Role.RECEIVER), route(async (req, res) => {
  const existing = await prisma.order.findUnique({ where: { id: routeParam(req, "id") } });
  if (!existing || existing.status !== "SUBMITTED") {
    return res.status(409).json({ error: "لا يمكن رفض الطلب في حالته الحالية." });
  }
  const order = await prisma.$transaction(async (tx) => {
    const updated = await tx.order.update({ where: { id: existing.id }, data: { status: "REJECTED" }, select: orderSelect });
    await addEvent(existing.id, "REJECTED", "تعذر تنفيذ الطلب وتم رفضه.", tx);
    return updated;
  });
  res.json({ order });
}));

const deliverySchema = z.object({
  collectionMethod: z.enum(["CASH", "TRANSFER"]),
  collectedAmount: z.number().finite().min(0).max(1000000)
});
app.post("/api/orders/:id/deliver", authenticate, allow(Role.DRIVER), route(async (req, res) => {
  const input = deliverySchema.parse(req.body);
  const user = (req as AuthenticatedRequest).user!;
  const existing = await prisma.order.findFirst({ where: { id: routeParam(req, "id"), assignedDriverId: user.id, status: "OUT_FOR_DELIVERY" } });
  if (!existing) return res.status(404).json({ error: "الطلب غير مسند إليك أو لم يعد قيد التوصيل." });
  const order = await prisma.$transaction(async (tx) => {
    const updated = await tx.order.update({
      where: { id: existing.id },
      data: { status: "DELIVERED", collectionMethod: input.collectionMethod, collectedAmount: input.collectedAmount },
      select: orderSelect
    });
    await addEvent(existing.id, "DELIVERED", `تم التسليم والتحصيل ${input.collectedAmount} (${input.collectionMethod}).`, tx);
    return updated;
  });
  res.json({ order });
}));

app.get("/api/admin/drivers", authenticate, allow(Role.ADMIN, Role.RECEIVER), route(async (_req, res) => {
  const drivers = await prisma.user.findMany({ where: { role: Role.DRIVER }, select: { id: true, name: true, email: true, active: true }, orderBy: { name: "asc" } });
  res.json({ drivers });
}));
const driverSchema = z.object({
  name: z.string().trim().min(2).max(100),
  email: z.string().email().max(254),
  password: z.string().min(12).max(72).refine((value) => Buffer.byteLength(value, "utf8") <= 72, "كلمة المرور طويلة جداً.")
});
app.post("/api/admin/drivers", authenticate, allow(Role.ADMIN), route(async (req, res) => {
  const input = driverSchema.parse(req.body);
  const driver = await prisma.user.create({
    data: { ...input, email: input.email.toLowerCase(), passwordHash: await bcrypt.hash(input.password, 12), role: Role.DRIVER },
    select: { id: true, name: true, email: true, active: true }
  });
  res.status(201).json({ driver });
}));

app.get("/api/admin/settings", authenticate, allow(Role.ADMIN, Role.RECEIVER), route(async (_req, res) => {
  const settings = await prisma.setting.findMany();
  res.json({ settings: Object.fromEntries(settings.map(({ key, value }) => [key, value])) });
}));
const settingsSchema = z.object({
  storeName: z.string().trim().min(2).max(100),
  currency: z.string().trim().min(1).max(12),
  deliveryFee: z.coerce.number().finite().min(0).max(1000000),
  quoteValidityHours: z.coerce.number().int().min(1).max(168),
  logoUrl: z.string().trim().max(100100).optional(),
  customerAppName: z.string().trim().min(2).max(50).optional(),
  driverAppName: z.string().trim().min(2).max(50).optional(),
  customerAppIcon: z.string().max(700_000).optional(),
  driverAppIcon: z.string().max(700_000).optional()
});
app.put("/api/admin/settings", authenticate, allow(Role.ADMIN), route(async (req, res) => {
  const input = settingsSchema.parse(req.body);
  if (input.logoUrl && !/^https:\/\//i.test(input.logoUrl) && !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]{1,100000}$/i.test(input.logoUrl)) {
    return res.status(400).json({ error: "يجب أن يكون الشعار رابط HTTPS أو صورة Base64 صغيرة." });
  }
  for (const [key, value] of [["customerAppIcon", input.customerAppIcon], ["driverAppIcon", input.driverAppIcon]] as const) {
    if (value && !decodeImageData(value)) return res.status(400).json({ error: `أيقونة ${key === "customerAppIcon" ? "العميل" : "المندوب"} غير صالحة.` });
  }
  const settings = await prisma.$transaction(Object.entries(input).map(([key, value]) =>
    prisma.setting.upsert({ where: { key }, create: { key, value: String(value ?? "") }, update: { value: String(value ?? "") } })
  ));
  res.json({ settings: Object.fromEntries(settings.map(({ key, value }) => [key, value])) });
}));

const webDist = path.resolve(__dirname, "../../../web/dist");
if (process.env.NODE_ENV === "production" && fs.existsSync(webDist)) {
  app.use(express.static(webDist, { index: false, maxAge: "1h" }));
  app.get("*", (req, res, next) => {
    if (req.path.startsWith("/api/")) return next();
    res.sendFile(path.join(webDist, "index.html"));
  });
}

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof ZodError) return res.status(400).json({ error: "البيانات المدخلة غير صالحة.", details: err.flatten() });
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return res.status(409).json({ error: "هذا البريد مستخدم بالفعل." });
  const status = typeof err === "object" && err !== null && "status" in err ? Number((err as { status: unknown }).status) : 500;
  if (status >= 500) console.error("API request failed", err);
  const message = err instanceof Error && status >= 400 && status < 500 ? err.message :
    status === 503 && err instanceof Error ? err.message : "حدث خطأ داخلي. حاول مرة أخرى.";
  res.status(status >= 400 && status < 600 ? status : 500).json({ error: message });
});

app.listen(port, () => console.log(`Grocery API listening on ${port}`));

process.on("SIGTERM", () => void prisma.$disconnect());
