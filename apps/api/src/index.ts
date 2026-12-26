import "dotenv/config";
import crypto from "node:crypto";
import path from "node:path";
import fs from "node:fs";
import express, { NextFunction, Request, Response } from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { unzipSync, zipSync } from "fflate";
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
app.use(express.json({ limit: "64kb" }));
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
  events: { orderBy: { createdAt: "asc" as const } }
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
  rawText: z.string().trim().min(2).max(5000),
  address: z.string().trim().min(5).max(500),
  notes: z.string().trim().max(1000).optional()
});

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

app.post("/api/orders", route(async (req, res) => {
  const input = createOrderSchema.parse(req.body);
  const trackingToken = crypto.randomBytes(32).toString("base64url");
  const order = await prisma.order.create({
    data: {
      ...input,
      trackingTokenHash: tokenDigest(trackingToken),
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
      status: true, items: true, deliveryFee: true, total: true, quoteExpiresAt: true,
      customerChangeNote: true, collectionMethod: true, collectedAmount: true,
      createdAt: true, updatedAt: true, events: { orderBy: { createdAt: "asc" } },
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
  logoUrl: z.string().trim().max(100100).optional()
});
app.put("/api/admin/settings", authenticate, allow(Role.ADMIN), route(async (req, res) => {
  const input = settingsSchema.parse(req.body);
  if (input.logoUrl && !/^https:\/\//i.test(input.logoUrl) && !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]{1,100000}$/i.test(input.logoUrl)) {
    return res.status(400).json({ error: "يجب أن يكون الشعار رابط HTTPS أو صورة Base64 صغيرة." });
  }
  const settings = await prisma.$transaction(Object.entries(input).map(([key, value]) =>
    prisma.setting.upsert({ where: { key }, create: { key, value: String(value ?? "") }, update: { value: String(value ?? "") } })
  ));
  res.json({ settings: Object.fromEntries(settings.map(({ key, value }) => [key, value])) });
}));

const apkInputSchema = z.object({
  target: z.enum(["customer", "driver"]),
  app_name: z.string().trim().min(2).max(40),
  package_name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*){1,5}$/),
  start_url: z.string().url().refine((value) => value.startsWith("https://"), "يجب أن يبدأ الرابط بـ HTTPS."),
  theme_color: z.string().regex(/^#[0-9a-fA-F]{6}$/)
});
function githubConfig() {
  const { GITHUB_TOKEN, REPO_OWNER, REPO_NAME } = process.env;
  if (!GITHUB_TOKEN || !REPO_OWNER || !REPO_NAME) {
    throw Object.assign(new Error("أكمل GITHUB_TOKEN وREPO_OWNER وREPO_NAME في إعدادات الخدمة أولاً."), { status: 503 });
  }
  return { token: GITHUB_TOKEN, owner: REPO_OWNER, repo: REPO_NAME };
}
app.post("/api/admin/apk/build", authenticate, allow(Role.ADMIN), route(async (req, res) => {
  const input = apkInputSchema.parse(req.body);
  const { token, owner, repo } = githubConfig();
  const workflow = process.env.GITHUB_WORKFLOW_FILE || "build-apks.yml";
  const branch = process.env.GITHUB_DEFAULT_BRANCH || "main";
  const response = await fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
    body: JSON.stringify({ ref: branch, inputs: input })
  });
  if (!response.ok) {
    const message = await response.text();
    console.error("GitHub Actions dispatch failed", response.status, message.slice(0, 1000));
    return res.status(502).json({ error: "فشل إطلاق بناء APK. تحقق من صلاحيات الرمز واسم المستودع." });
  }
  res.status(202).json({ message: "تم إرسال طلب البناء إلى GitHub Actions.", workflowUrl: `https://github.com/${owner}/${repo}/actions/workflows/${workflow}` });
}));
app.get("/api/admin/apk/status", authenticate, allow(Role.ADMIN), route(async (_req, res) => {
  const { token, owner, repo } = githubConfig();
  const workflow = process.env.GITHUB_WORKFLOW_FILE || "build-apks.yml";
  const response = await fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/${encodeURIComponent(workflow)}/runs?per_page=5`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" }
  });
  if (!response.ok) {
    console.error("GitHub Actions status request failed", response.status);
    return res.status(502).json({ error: "تعذر قراءة حالة بناء APK من GitHub." });
  }
  const data = await response.json() as { workflow_runs?: Array<{ id: number; status: string; conclusion: string | null; html_url: string; created_at: string }> };
  const runs = [];
  for (const run of data.workflow_runs || []) {
    const artifactResponse = await fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${run.id}/artifacts`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" }
    });
    if (!artifactResponse.ok) {
      console.error("GitHub Actions artifact status request failed", artifactResponse.status);
      return res.status(502).json({ error: "تعذر قراءة ملفات APK من GitHub." });
    }
    const artifacts = await artifactResponse.json() as { artifacts?: Array<{ name: string; expired: boolean }> };
    const artifact = (artifacts.artifacts || []).find((item) =>
      ["customer-android-apk", "driver-android-apk"].includes(item.name) && !item.expired
    );
    runs.push({
      id: run.id,
      status: run.status,
      conclusion: run.conclusion,
      url: run.html_url,
      artifactName: artifact?.name || null,
      artifactDownloadUrl: artifact ? `/api/admin/apk/runs/${run.id}/artifact` : null,
      createdAt: run.created_at
    });
  }
  res.json({ runs });
}));

app.get("/api/admin/apk/runs/:runId/artifact", authenticate, allow(Role.ADMIN), route(async (req, res) => {
  const runId = routeParam(req, "runId");
  if (!/^\d+$/.test(runId) || !Number.isSafeInteger(Number(runId))) {
    return res.status(400).json({ error: "معرّف تشغيل البناء غير صالح." });
  }
  const { token, owner, repo } = githubConfig();
  const artifactsResponse = await fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${runId}/artifacts`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" }
  });
  if (!artifactsResponse.ok) {
    console.error("GitHub artifact lookup failed", artifactsResponse.status);
    return res.status(502).json({ error: "تعذر العثور على ملف APK في GitHub." });
  }
  const artifacts = await artifactsResponse.json() as { artifacts?: Array<{ id: number; name: string; expired: boolean }> };
  const artifact = (artifacts.artifacts || []).find((item) =>
    ["customer-android-apk", "driver-android-apk"].includes(item.name) && !item.expired
  );
  if (!artifact) return res.status(404).json({ error: "ملف APK غير موجود أو انتهت صلاحيته." });
  const downloadResponse = await fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/artifacts/${artifact.id}/zip`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" }
  });
  if (!downloadResponse.ok) {
    console.error("GitHub artifact download failed", downloadResponse.status);
    return res.status(502).json({ error: "تعذر تنزيل ملف APK من GitHub." });
  }
  const archive = Buffer.from(await downloadResponse.arrayBuffer());
  const apkFiles = Object.entries(unzipSync(archive)).filter(([name, contents]) => name.endsWith(".apk") && contents.byteLength > 0);
  if (apkFiles.length !== 1) return res.status(502).json({ error: "لم يتضمن Artifact ملف APK صالحاً." });
  const [apkPath, apkContents] = apkFiles[0];
  res.setHeader("Content-Type", "application/vnd.android.package-archive");
  res.setHeader("Content-Disposition", `attachment; filename="${path.basename(apkPath)}"`);
  res.send(Buffer.from(apkContents));
}));

app.get("/api/admin/apk/config.zip", authenticate, allow(Role.ADMIN), route(async (_req, res) => {
  const bundleDir = path.resolve(__dirname, "../../../../mobile-wrappers");
  if (!fs.existsSync(bundleDir)) return res.status(404).json({ error: "ملفات إعداد تطبيقات الجوال غير متاحة." });
  const entries: Record<string, Uint8Array> = {};
  const collectFiles = (directory: string, prefix: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const fullPath = path.join(directory, entry.name);
      const archivePath = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) collectFiles(fullPath, archivePath);
      else if (entry.isFile()) entries[archivePath] = fs.readFileSync(fullPath);
    }
  };
  collectFiles(bundleDir, "mobile-wrappers");
  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Disposition", 'attachment; filename="mobile-wrappers-config.zip"');
  res.send(zipSync(entries, { level: 6 }));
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
  res.status(status >= 400 && status < 600 ? status : 500).json({ error: status === 503 && err instanceof Error ? err.message : "حدث خطأ داخلي. حاول مرة أخرى." });
});

app.listen(port, () => console.log(`Grocery API listening on ${port}`));

process.on("SIGTERM", () => void prisma.$disconnect());
