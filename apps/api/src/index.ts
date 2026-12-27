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
import webpush from "web-push";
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
const vapidPublicKey = process.env.VAPID_PUBLIC_KEY?.trim() || "";
const vapidPrivateKey = process.env.VAPID_PRIVATE_KEY?.trim() || "";
const vapidSubject = process.env.VAPID_SUBJECT?.trim() || "";
const pushConfigured = Boolean(vapidPublicKey && vapidPrivateKey && vapidSubject);
if (pushConfigured) webpush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);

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
  let subject: string;
  try {
    const payload = jwt.verify(token, jwtSecret!) as { sub: string };
    subject = payload.sub;
  } catch {
    return res.status(401).json({ error: "جلسة الدخول غير صالحة." });
  }
  void prisma.user.findUnique({ where: { id: subject }, select: { id: true, role: true, name: true, active: true } })
    .then((user) => {
      if (!user || !user.active) return res.status(401).json({ error: "هذا الحساب غير نشط أو لم يعد موجوداً." });
      req.user = { id: user.id, role: user.role, name: user.name };
      next();
    })
    .catch(next);
}

function optionalAuthenticate(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  if (!req.headers.authorization) return next();
  return authenticate(req, res, next);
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
  customerId: true,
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
  staffResponseNote: true,
  assignedDriverId: true,
  assignedDriver: { select: { id: true, name: true } },
  collectionMethod: true,
  collectedAmount: true,
  createdAt: true,
  updatedAt: true,
  events: { orderBy: { createdAt: "asc" as const } },
  photos: { select: { id: true, sender: true, caption: true, contentType: true, createdAt: true }, orderBy: { createdAt: "asc" as const } }
};

async function addEvent(orderId: string, status: OrderStatus, message?: string, tx: Prisma.TransactionClient = prisma) {
  await tx.orderEvent.create({ data: { orderId, status, message } });
}

type PushPayload = { title: string; body: string; url: string; tag: string };
async function deliverPush(recipientType: "USER" | "CUSTOMER", recipientId: string, payload: PushPayload) {
  if (!pushConfigured) return 0;
  const subscriptions = await prisma.pushSubscription.findMany({
    where: recipientType === "USER" ? { userId: recipientId } : { customerId: recipientId }
  });
  let delivered = 0;
  await Promise.all(subscriptions.map(async (subscription) => {
    try {
      await webpush.sendNotification({
        endpoint: subscription.endpoint,
        keys: { p256dh: subscription.p256dh, auth: subscription.auth }
      }, JSON.stringify(payload), { TTL: 60 * 60 * 24, urgency: "high" });
      delivered += 1;
    } catch (error) {
      const statusCode = typeof error === "object" && error !== null && "statusCode" in error
        ? Number((error as { statusCode: unknown }).statusCode) : 0;
      if (statusCode === 404 || statusCode === 410) {
        await prisma.pushSubscription.delete({ where: { id: subscription.id } });
      } else {
        console.error("Web Push delivery failed.", { recipientType, recipientId, statusCode });
      }
    }
  }));
  return delivered;
}

async function createNotification(recipientType: "USER" | "CUSTOMER", recipientId: string, title: string, body: string, url: string) {
  const notification = await prisma.notification.create({
    data: {
      recipientType,
      recipientId,
      title,
      body,
      url,
      ...(recipientType === "USER" ? { userId: recipientId } : { customerId: recipientId })
    }
  });
  const pushSent = await deliverPush(recipientType, recipientId, { title, body, url, tag: notification.id });
  return { notification, pushSent };
}

async function safeCreateNotification(recipientType: "USER" | "CUSTOMER", recipientId: string, title: string, body: string, url: string) {
  try {
    await createNotification(recipientType, recipientId, title, body, url);
  } catch (error) {
    console.error("Could not deliver application notification.", { recipientType, recipientId, error });
  }
}

async function notifyStaff(roles: Role[], title: string, body: string, url: string) {
  try {
    const users = await prisma.user.findMany({ where: { role: { in: roles }, active: true }, select: { id: true } });
    await Promise.all(users.map(({ id }) =>
      safeCreateNotification("USER", id, title, body, url)
    ));
  } catch (error) {
    console.error("Could not notify staff.", { roles, error });
  }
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

app.get("/api/notifications/vapid-public-key", (_req, res) => {
  res.setHeader("Cache-Control", "public, max-age=3600");
  res.json({ publicKey: vapidPublicKey || null, configured: pushConfigured });
});

app.get("/api/notifications", authenticate, route(async (req, res) => {
  const user = (req as AuthenticatedRequest).user!;
  const notifications = await prisma.notification.findMany({
    where: { recipientType: "USER", recipientId: user.id },
    orderBy: { createdAt: "desc" },
    take: 30
  });
  res.json({ notifications, unreadCount: notifications.filter((notification) => !notification.readAt).length });
}));

app.post("/api/notifications/:id/read", authenticate, route(async (req, res) => {
  const user = (req as AuthenticatedRequest).user!;
  const result = await prisma.notification.updateMany({
    where: { id: routeParam(req, "id"), recipientType: "USER", recipientId: user.id, readAt: null },
    data: { readAt: new Date() }
  });
  res.json({ read: result.count > 0 });
}));

const pushSubscriptionSchema = z.object({
  endpoint: z.string().url().max(2048).refine((value) => {
    const url = new URL(value);
    return url.protocol === "https:" && [
      "fcm.googleapis.com", "fcmregistrations.googleapis.com", "push.services.mozilla.com",
      "push.apple.com", "notify.windows.com"
    ].some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));
  }, "عنوان الإشعار يجب أن يكون من خدمة Web Push موثوقة."),
  keys: z.object({ p256dh: z.string().min(20).max(256), auth: z.string().min(10).max(256) })
});
app.post("/api/push-subscriptions/staff", authenticate, route(async (req, res) => {
  if (!pushConfigured) return res.status(503).json({ error: "إشعارات الخلفية غير مهيأة. أضف مفاتيح VAPID إلى إعدادات الخادم." });
  const user = (req as AuthenticatedRequest).user!;
  const subscription = pushSubscriptionSchema.parse(req.body);
  await prisma.pushSubscription.upsert({
    where: { endpoint: subscription.endpoint },
    create: { endpoint: subscription.endpoint, p256dh: subscription.keys.p256dh, auth: subscription.keys.auth, userId: user.id },
    update: { p256dh: subscription.keys.p256dh, auth: subscription.keys.auth, userId: user.id, customerId: null }
  });
  res.status(201).json({ subscribed: true });
}));

app.delete("/api/push-subscriptions/staff", authenticate, route(async (req, res) => {
  const user = (req as AuthenticatedRequest).user!;
  const endpoint = z.string().url().max(2048).parse(req.body.endpoint);
  await prisma.pushSubscription.deleteMany({ where: { endpoint, userId: user.id } });
  res.json({ unsubscribed: true });
}));

const photoAttachmentSchema = z.object({
  caption: z.string().trim().max(160).default("صنف مرفق بالصورة"),
  dataUrl: z.string().max(700_000).regex(/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/i)
});

const createOrderSchema = z.object({
  customerName: z.string().trim().min(2).max(100),
  customerPhone: z.string().trim().min(5).max(40),
  rawText: z.string().trim().max(5000).default(""),
  address: z.string().trim().max(500).default(""),
  latitude: z.number().finite().min(-90).max(90).optional(),
  longitude: z.number().finite().min(-180).max(180).optional(),
  notes: z.string().trim().max(1000).optional(),
  photos: z.array(photoAttachmentSchema).max(3).default([])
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
  const order = await prisma.$transaction(async (tx) => {
    const customer = await tx.customer.upsert({
      where: { phone: input.customerPhone },
      create: {
        name: input.customerName,
        phone: input.customerPhone,
        address: input.address || "موقع محدد على الخريطة",
        latitude: input.latitude,
        longitude: input.longitude
      },
      update: {
        name: input.customerName,
        address: input.address || "موقع محدد على الخريطة",
        latitude: input.latitude,
        longitude: input.longitude
      }
    });
    return tx.order.create({
      data: {
        ...orderInput,
        customerId: customer.id,
        rawText: input.rawText || (photos.length ? "منتج/منتجات مرفقة بالصور" : ""),
        address: input.address || "موقع محدد على الخريطة",
        trackingTokenHash: tokenDigest(trackingToken),
        photos: { create: photos.map((photo) => ({
          caption: photo.caption,
          contentType: photo.image!.mimeType,
          bytes: photo.image!.bytes,
          sender: "CUSTOMER" as const
        })) },
        events: { create: { status: "SUBMITTED", message: "تم استلام الطلب." } }
      },
      select: orderSelect
    });
  });
  if (order.customerId) await safeCreateNotification("CUSTOMER", order.customerId, "تم استلام طلبك", "وصل طلبك إلى المتجر، وسيتم إشعارك عند تجهيز التسعير.", "/c");
  await notifyStaff([Role.ADMIN, Role.RECEIVER], "طلب جديد بانتظار التسعير", `طلب جديد من ${order.customerName}. افتح صندوق الوارد لتسعيره.`, "/admin");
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
      customerChangeNote: true, staffResponseNote: true, collectionMethod: true, collectedAmount: true,
      createdAt: true, updatedAt: true, events: { orderBy: { createdAt: "asc" } },
      photos: { select: { id: true, sender: true, caption: true, contentType: true, createdAt: true }, orderBy: { createdAt: "asc" } },
      assignedDriver: { select: { name: true } }
    }
  });
  res.json({ order });
}));

app.get("/api/orders/:id/notifications", route(async (req, res) => {
  const token = typeof req.query.token === "string" ? req.query.token : "";
  const order = await prisma.order.findUnique({ where: { id: routeParam(req, "id") }, select: { trackingTokenHash: true, customerId: true } });
  if (!order || !order.customerId || !isValidTrackingToken(token, order.trackingTokenHash)) {
    return res.status(404).json({ error: "تعذر العثور على إشعارات هذا العميل." });
  }
  const notifications = await prisma.notification.findMany({
    where: { recipientType: "CUSTOMER", recipientId: order.customerId },
    orderBy: { createdAt: "desc" },
    take: 30
  });
  res.json({ notifications, unreadCount: notifications.filter((notification) => !notification.readAt).length });
}));

app.post("/api/orders/:id/notifications/:notificationId/read", route(async (req, res) => {
  const token = req.headers["x-tracking-token"];
  const order = await prisma.order.findUnique({ where: { id: routeParam(req, "id") }, select: { trackingTokenHash: true, customerId: true } });
  if (!order || !order.customerId || typeof token !== "string" || !isValidTrackingToken(token, order.trackingTokenHash)) {
    return res.status(404).json({ error: "تعذر العثور على إشعار العميل." });
  }
  const result = await prisma.notification.updateMany({
    where: { id: routeParam(req, "notificationId"), recipientType: "CUSTOMER", recipientId: order.customerId, readAt: null },
    data: { readAt: new Date() }
  });
  res.json({ read: result.count > 0 });
}));

app.post("/api/orders/:id/push-subscription", route(async (req, res) => {
  if (!pushConfigured) return res.status(503).json({ error: "إشعارات الخلفية غير مهيأة حالياً." });
  const token = req.headers["x-tracking-token"];
  const order = await prisma.order.findUnique({ where: { id: routeParam(req, "id") }, select: { trackingTokenHash: true, customerId: true } });
  if (!order || !order.customerId || typeof token !== "string" || !isValidTrackingToken(token, order.trackingTokenHash)) {
    return res.status(404).json({ error: "تعذر تفعيل إشعارات هذا الطلب." });
  }
  const subscription = pushSubscriptionSchema.parse(req.body);
  await prisma.pushSubscription.upsert({
    where: { endpoint: subscription.endpoint },
    create: { endpoint: subscription.endpoint, p256dh: subscription.keys.p256dh, auth: subscription.keys.auth, customerId: order.customerId },
    update: { p256dh: subscription.keys.p256dh, auth: subscription.keys.auth, customerId: order.customerId, userId: null }
  });
  res.status(201).json({ subscribed: true });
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
  await notifyStaff([Role.ADMIN, Role.RECEIVER], "تحديث من العميل", `${found.customerName} ${input.action === "approve" ? "وافق على التسعير" : input.action === "change" ? "طلب تعديل التسعير" : "ألغى الطلب"}.`, "/admin");
  res.json({ order });
}));

app.get("/api/orders", authenticate, route(async (req, res) => {
  const user = (req as AuthenticatedRequest).user!;
  const where = user.role === Role.DRIVER ? { assignedDriverId: user.id } : {};
  const orders = await prisma.order.findMany({ where, select: orderSelect, orderBy: { createdAt: "desc" }, take: 100 });
  res.json({ orders });
}));

app.get("/api/admin/orders", authenticate, allow(Role.ADMIN, Role.RECEIVER), route(async (req, res) => {
  const search = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 100) : "";
  const status = typeof req.query.status === "string" ? req.query.status : "";
  const page = Math.max(1, Number.parseInt(String(req.query.page || "1"), 10) || 1);
  const pageSize = 50;
  const where: Prisma.OrderWhereInput = {
    ...(status && Object.values(OrderStatus).includes(status as OrderStatus) ? { status: status as OrderStatus } : {}),
    ...(search ? {
      OR: [
        { customerName: { contains: search, mode: "insensitive" } },
        { customerPhone: { contains: search } },
        { rawText: { contains: search, mode: "insensitive" } },
        { id: { contains: search, mode: "insensitive" } }
      ]
    } : {})
  };
  const [total, orders] = await prisma.$transaction([
    prisma.order.count({ where }),
    prisma.order.findMany({
      where, select: orderSelect, orderBy: { createdAt: "desc" },
      skip: (page - 1) * pageSize, take: pageSize
    })
  ]);
  res.json({ orders, total, page, pages: Math.ceil(total / pageSize) });
}));

app.delete("/api/admin/orders/:id", authenticate, allow(Role.ADMIN), route(async (req, res) => {
  const id = routeParam(req, "id");
  const order = await prisma.order.findUnique({ where: { id }, select: { id: true } });
  if (!order) return res.status(404).json({ error: "الطلب غير موجود أو حُذف مسبقاً." });
  await prisma.order.delete({ where: { id } });
  res.json({ deleted: true });
}));

app.get("/api/orders/:id/photos/:photoId", optionalAuthenticate, route(async (req, res) => {
  const user = (req as AuthenticatedRequest).user;
  const orderId = routeParam(req, "id");
  if (user && ![Role.ADMIN, Role.RECEIVER, Role.DRIVER].includes(user.role)) {
    return res.status(403).json({ error: "لا تملك صلاحية عرض هذه الصورة." });
  }
  if (user?.role === Role.DRIVER) {
    const assigned = await prisma.order.findFirst({ where: { id: orderId, assignedDriverId: user.id }, select: { id: true } });
    if (!assigned) return res.status(404).json({ error: "الصورة غير متاحة لهذا الحساب." });
  } else if (!user) {
    const order = await prisma.order.findUnique({ where: { id: orderId }, select: { trackingTokenHash: true } });
    const trackingToken = req.headers["x-tracking-token"];
    if (!order || typeof trackingToken !== "string" || !isValidTrackingToken(trackingToken, order.trackingTokenHash)) {
      return res.status(404).json({ error: "الصورة غير متاحة لهذا الطلب." });
    }
  }
  const photo = await prisma.orderPhoto.findFirst({
    where: {
      id: routeParam(req, "photoId"),
      orderId
    },
    select: { bytes: true, contentType: true }
  });
  if (!photo) return res.status(404).json({ error: "الصورة غير متاحة لهذا الحساب." });
  res.setHeader("Content-Type", photo.contentType);
  res.setHeader("Content-Disposition", "inline");
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.send(Buffer.from(photo.bytes));
}));

const staffResponseSchema = z.object({
  note: z.string().trim().max(1000).default(""),
  photos: z.array(photoAttachmentSchema).max(3).default([])
}).superRefine((input, ctx) => {
  if (!input.note && input.photos.length === 0) {
    ctx.addIssue({ code: "custom", path: ["note"], message: "أضف ملاحظة أو صورة قبل الإرسال." });
  }
  const totalBytes = input.photos.reduce((sum, photo) => sum + Buffer.byteLength(photo.dataUrl.split(",")[1], "base64"), 0);
  if (totalBytes > 1_500_000) {
    ctx.addIssue({ code: "custom", path: ["photos"], message: "الحجم الإجمالي للصور كبير جداً." });
  }
});

app.post("/api/orders/:id/staff-response", authenticate, allow(Role.ADMIN, Role.RECEIVER), route(async (req, res) => {
  const input = staffResponseSchema.parse(req.body);
  const existing = await prisma.order.findUnique({ where: { id: routeParam(req, "id") } });
  if (!existing || existing.status !== "PRICED_PENDING_APPROVAL") {
    return res.status(409).json({ error: "يمكن إرسال صورة أو ملاحظة عند انتظار موافقة العميل فقط." });
  }
  const photos = input.photos.map((photo) => ({ ...photo, image: decodeImageData(photo.dataUrl) }));
  if (photos.some((photo) => !photo.image)) return res.status(400).json({ error: "إحدى الصور المرفقة ليست صورة صالحة." });
  const order = await prisma.$transaction(async (tx) => {
    const updated = await tx.order.update({
      where: { id: existing.id },
      data: {
        staffResponseNote: input.note || null,
        photos: { create: photos.map((photo) => ({
          sender: "STAFF" as const,
          caption: photo.caption || "صورة من المتجر",
          contentType: photo.image!.mimeType,
          bytes: photo.image!.bytes
        })) }
      },
      select: orderSelect
    });
    await addEvent(existing.id, existing.status, input.note ? `رسالة من المتجر: ${input.note}` : "أرسل المتجر صورة للعميل.", tx);
    return updated;
  });
  if (order.customerId) {
    await safeCreateNotification("CUSTOMER", order.customerId, "رسالة جديدة من المتجر", "راجع صورة المنتج أو الملاحظة ثم وافق على التسعير أو أرسل ملاحظتك.", "/c");
  }
  res.json({ order });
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
  if (order.customerId) await safeCreateNotification("CUSTOMER", order.customerId, "تسعير طلبك جاهز", "راجع أسعار الأصناف ورسوم التوصيل ثم اختر الموافقة أو طلب التعديل.", "/c");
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
  await safeCreateNotification("USER", driver.id, "طلب توصيل جديد", `تم إسناد طلب من ${order.customerName} إليك. افتح قائمة التوصيل للتفاصيل.`, "/driver");
  if (order.customerId) await safeCreateNotification("CUSTOMER", order.customerId, "طلبك في الطريق", "تم تجهيز طلبك وإسناده إلى مندوب التوصيل.", "/c");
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
  if (order.customerId) await safeCreateNotification("CUSTOMER", order.customerId, "تحديث على طلبك", "تعذر تنفيذ الطلب. تواصل مع المتجر إذا احتجت إلى مساعدة.", "/c");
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
  if (existing.customerId) await safeCreateNotification("CUSTOMER", existing.customerId, "تم تسليم الطلب", "تم تأكيد التسليم والتحصيل. شكراً لطلبك!", "/c");
  res.json({ order });
}));

app.get("/api/admin/drivers", authenticate, allow(Role.ADMIN, Role.RECEIVER), route(async (_req, res) => {
  const drivers = await prisma.user.findMany({
    where: { role: Role.DRIVER },
    select: { id: true, name: true, email: true, phone: true, active: true, createdAt: true },
    orderBy: { name: "asc" }
  });
  res.json({ drivers });
}));
const driverSchema = z.object({
  name: z.string().trim().min(2).max(100),
  email: z.string().email().max(254),
  phone: z.string().trim().max(40).optional().default(""),
  password: z.string().min(12).max(72).refine((value) => Buffer.byteLength(value, "utf8") <= 72, "كلمة المرور طويلة جداً.")
});
app.post("/api/admin/drivers", authenticate, allow(Role.ADMIN), route(async (req, res) => {
  const input = driverSchema.parse(req.body);
  const { password, ...details } = input;
  const driver = await prisma.user.create({
    data: { ...details, email: details.email.toLowerCase(), passwordHash: await bcrypt.hash(password, 12), role: Role.DRIVER },
    select: { id: true, name: true, email: true, phone: true, active: true, createdAt: true }
  });
  res.status(201).json({ driver });
}));

const updateDriverSchema = z.object({
  name: z.string().trim().min(2).max(100).optional(),
  email: z.string().email().max(254).optional(),
  phone: z.string().trim().max(40).optional(),
  active: z.boolean().optional(),
  password: z.string().min(12).max(72).refine((value) => Buffer.byteLength(value, "utf8") <= 72, "كلمة المرور طويلة جداً.").optional()
}).refine((value) => Object.keys(value).length > 0, "أدخل تعديلاً واحداً على الأقل.");
app.put("/api/admin/drivers/:id", authenticate, allow(Role.ADMIN), route(async (req, res) => {
  const input = updateDriverSchema.parse(req.body);
  const id = routeParam(req, "id");
  const exists = await prisma.user.findFirst({ where: { id, role: Role.DRIVER } });
  if (!exists) return res.status(404).json({ error: "حساب المندوب غير موجود." });
  const { password, ...details } = input;
  const driver = await prisma.user.update({
    where: { id },
    data: {
      ...details,
      ...(details.email ? { email: details.email.toLowerCase() } : {}),
      ...(password ? { passwordHash: await bcrypt.hash(password, 12) } : {})
    },
    select: { id: true, name: true, email: true, phone: true, active: true, createdAt: true }
  });
  res.json({ driver });
}));

app.delete("/api/admin/drivers/:id", authenticate, allow(Role.ADMIN), route(async (req, res) => {
  const id = routeParam(req, "id");
  const driver = await prisma.user.findFirst({ where: { id, role: Role.DRIVER } });
  if (!driver) return res.status(404).json({ error: "حساب المندوب غير موجود." });
  const activeOrders = await prisma.order.count({ where: { assignedDriverId: id, status: "OUT_FOR_DELIVERY" } });
  if (activeOrders) return res.status(409).json({ error: "لا يمكن حذف المندوب ولديه طلبات قيد التوصيل. أعد إسنادها أولاً." });
  await prisma.user.delete({ where: { id } });
  res.json({ deleted: true });
}));

app.get("/api/admin/customers", authenticate, allow(Role.ADMIN), route(async (req, res) => {
  const search = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 100) : "";
  const page = Math.max(1, Number.parseInt(String(req.query.page || "1"), 10) || 1);
  const where: Prisma.CustomerWhereInput = search ? {
      OR: [
        { name: { contains: search, mode: "insensitive" } },
        { phone: { contains: search } },
        { address: { contains: search, mode: "insensitive" } }
      ]
    } : {};
  const [total, customers] = await prisma.$transaction([
    prisma.customer.count({ where }),
    prisma.customer.findMany({
      where,
      select: {
        id: true, name: true, phone: true, address: true, latitude: true, longitude: true,
        createdAt: true, updatedAt: true, _count: { select: { orders: true } }
      },
      orderBy: { updatedAt: "desc" },
      skip: (page - 1) * 50,
      take: 50
    })
  ]);
  res.json({
    customers: customers.map(({ _count, ...customer }) => ({ ...customer, orderCount: _count.orders })),
    total, page, pages: Math.ceil(total / 50)
  });
}));

const customerAdminSchema = z.object({
  name: z.string().trim().min(2).max(100),
  phone: z.string().trim().min(5).max(40),
  address: z.string().trim().max(500).default(""),
  latitude: z.number().finite().min(-90).max(90).nullable().optional(),
  longitude: z.number().finite().min(-180).max(180).nullable().optional()
}).superRefine((value, ctx) => {
  if ((value.latitude == null) !== (value.longitude == null)) {
    ctx.addIssue({ code: "custom", path: ["latitude"], message: "أرسل إحداثيي الموقع معاً أو اتركهما فارغين." });
  }
});
app.post("/api/admin/customers", authenticate, allow(Role.ADMIN), route(async (req, res) => {
  const input = customerAdminSchema.parse(req.body);
  const customer = await prisma.customer.create({ data: input });
  res.status(201).json({ customer });
}));
app.put("/api/admin/customers/:id", authenticate, allow(Role.ADMIN), route(async (req, res) => {
  const input = customerAdminSchema.parse(req.body);
  const id = routeParam(req, "id");
  const exists = await prisma.customer.findUnique({ where: { id }, select: { id: true } });
  if (!exists) return res.status(404).json({ error: "حساب العميل غير موجود." });
  const customer = await prisma.customer.update({ where: { id }, data: input });
  res.json({ customer });
}));

app.delete("/api/admin/customers/:id", authenticate, allow(Role.ADMIN), route(async (req, res) => {
  const id = routeParam(req, "id");
  const exists = await prisma.customer.findUnique({ where: { id }, select: { id: true } });
  if (!exists) return res.status(404).json({ error: "حساب العميل غير موجود." });
  await prisma.customer.delete({ where: { id } });
  res.json({ deleted: true });
}));

const manualNotificationSchema = z.object({
  recipientType: z.enum(["USER", "CUSTOMER"]),
  recipientId: z.string().min(1),
  title: z.string().trim().min(2).max(100),
  body: z.string().trim().min(2).max(500)
});
app.post("/api/admin/notifications", authenticate, allow(Role.ADMIN), route(async (req, res) => {
  const input = manualNotificationSchema.parse(req.body);
  if (input.recipientType === "USER") {
    const user = await prisma.user.findFirst({ where: { id: input.recipientId, role: Role.DRIVER, active: true }, select: { id: true } });
    if (!user) return res.status(404).json({ error: "حساب المندوب غير موجود أو غير نشط." });
  } else {
    const customer = await prisma.customer.findUnique({ where: { id: input.recipientId }, select: { id: true } });
    if (!customer) return res.status(404).json({ error: "حساب العميل غير موجود." });
  }
  const result = await createNotification(input.recipientType, input.recipientId, input.title, input.body, input.recipientType === "USER" ? "/driver" : "/c");
  res.status(201).json({ ...result, pushConfigured });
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
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return res.status(409).json({ error: "البريد الإلكتروني أو رقم الجوال مستخدم بالفعل." });
  const status = typeof err === "object" && err !== null && "status" in err ? Number((err as { status: unknown }).status) : 500;
  if (status >= 500) console.error("API request failed", err);
  const message = err instanceof Error && status >= 400 && status < 500 ? err.message :
    status === 503 && err instanceof Error ? err.message : "حدث خطأ داخلي. حاول مرة أخرى.";
  res.status(status >= 400 && status < 600 ? status : 500).json({ error: message });
});

app.listen(port, () => console.log(`Grocery API listening on ${port}`));

process.on("SIGTERM", () => void prisma.$disconnect());
