import { ChangeEvent, FormEvent, ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDownLeft, ArrowLeft, ArrowUpRight, Bell, Check, CheckCircle2, Clock3,
  ImagePlus, MapPin, Menu, PackageCheck, Plus, RefreshCw, Search, Send, Settings2, ShoppingBasket, Smartphone,
  Truck, UserRound, X, Pencil, Trash2
} from "lucide-react";
import L from "leaflet";
import { MapContainer, Marker, TileLayer, useMap, useMapEvents } from "react-leaflet";
import "leaflet/dist/leaflet.css";

const API = import.meta.env.VITE_API_URL || "";
type Role = "ADMIN" | "RECEIVER" | "DRIVER";
type OrderStatus = "SUBMITTED" | "PRICED_PENDING_APPROVAL" | "APPROVED_PREPARING" | "OUT_FOR_DELIVERY" | "DELIVERED" | "CANCELLED" | "REJECTED";
type Item = { id?: string; name: string; quantity: string; unitPrice: string | number; lineTotal: string | number };
type Order = {
  id: string; customerName: string; customerPhone: string; rawText: string; address: string; notes?: string | null;
  latitude?: number | null; longitude?: number | null; photos?: Array<{ id: string; sender: "CUSTOMER" | "STAFF"; caption: string; contentType: string }>;
  status: OrderStatus; items: Item[]; deliveryFee: string | number; total: string | number;
  quoteExpiresAt?: string | null; customerChangeNote?: string | null; staffResponseNote?: string | null; createdAt: string; updatedAt: string;
  assignedDriver?: { id: string; name: string } | null; collectionMethod?: "CASH" | "TRANSFER" | null;
  collectedAmount?: string | number | null; events?: Array<{ status: OrderStatus; message?: string | null; createdAt: string }>;
};
type StaffSession = { token: string; user: { id: string; name: string; email: string; role: Role } };
type DraftItem = { name: string; quantity: string; unitPrice: string };
type CustomerProfile = { customerName: string; customerPhone: string; address: string; latitude: number; longitude: number };
type PhotoAttachment = { caption: string; dataUrl: string };
type AppSettings = { storeName: string; currency: string; deliveryFee: string; quoteValidityHours: string; logoUrl: string; customerAppName: string; driverAppName: string; customerAppIcon: string; driverAppIcon: string };
type InstallPromptEvent = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: "accepted" | "dismissed" }> };
type AppNotification = { id: string; title: string; body: string; url: string; readAt: string | null; createdAt: string };
type PushSubscriptionResponse = { publicKey: string | null; configured: boolean };
type CustomerAccount = { id: string; name: string; phone: string; address: string; latitude: number | null; longitude: number | null; orderCount: number; updatedAt: string };
type DriverAccount = { id: string; name: string; email: string; phone: string | null; active: boolean; createdAt: string };
const statuses: Record<OrderStatus, string> = {
  SUBMITTED: "بانتظار التسعير", PRICED_PENDING_APPROVAL: "بانتظار موافقتك", APPROVED_PREPARING: "قيد التجهيز",
  OUT_FOR_DELIVERY: "في الطريق إليك", DELIVERED: "تم التوصيل", CANCELLED: "ملغي", REJECTED: "مرفوض"
};
const initialSettings: AppSettings = { storeName: "بقالة الحي", currency: "ر.س", deliveryFee: "10", quoteValidityHours: "24", logoUrl: "", customerAppName: "بقالة الحي", driverAppName: "مندوب بقالة الحي", customerAppIcon: "", driverAppIcon: "" };
const locationIcon = L.divIcon({ className: "map-pin", html: "<span></span>", iconSize: [28, 38], iconAnchor: [14, 36] });

async function request<T>(url: string, options: RequestInit = {}, token?: string): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body) headers.set("Content-Type", "application/json");
  if (token) headers.set("Authorization", `Bearer ${token}`);
  const response = await fetch(`${API}${url}`, { ...options, headers });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "تعذر إكمال العملية.");
  return data as T;
}
function money(value: number | string, currency: string) {
  return `${Number(value || 0).toLocaleString("ar")} ${currency}`;
}
function mapLink(order: Order) {
  const destination = typeof order.latitude === "number" && typeof order.longitude === "number"
    ? `${order.latitude},${order.longitude}` : order.address;
  return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(destination)}`;
}
function getStoredSession(): StaffSession | null {
  try { return JSON.parse(localStorage.getItem("staff-session") || "null") as StaffSession | null; } catch { return null; }
}
function getStoredProfile(): CustomerProfile | null {
  try {
    const value = JSON.parse(localStorage.getItem("customer-profile") || "null") as CustomerProfile | null;
    return value && value.customerName && value.customerPhone && Number.isFinite(value.latitude) && Number.isFinite(value.longitude) ? value : null;
  } catch { return null; }
}
async function resizeImage(file: File, maxDimension = 1200, maxBytes = 500_000): Promise<string> {
  if (!file.type.startsWith("image/")) throw new Error("اختر ملف صورة صالحاً.");
  if (file.size > 12_000_000) throw new Error("حجم الصورة الأصلية يجب أن يكون أقل من 12 ميغابايت.");
  const image = await createImageBitmap(file);
  try {
    const scale = Math.min(1, maxDimension / Math.max(image.width, image.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("تعذر تجهيز الصورة في هذا المتصفح.");
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.82, 0.68, 0.52]) {
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
      if (blob && blob.size <= maxBytes) {
        return await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(new Error("تعذر قراءة الصورة."));
          reader.readAsDataURL(blob);
        });
      }
    }
    throw new Error("الصورة ما زالت كبيرة بعد تصغيرها. اختر صورة أصغر.");
  } finally { image.close(); }
}
function playOrderAlert() {
  try {
    const audio = new AudioContext();
    [987.77, 1174.66, 987.77].forEach((frequency, index) => {
      const start = audio.currentTime + index * 0.32;
      const oscillator = audio.createOscillator();
      const gain = audio.createGain();
      oscillator.type = "triangle";
      oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.35, start + 0.025);
      gain.gain.setValueAtTime(0.35, start + 0.16);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.25);
      oscillator.connect(gain);
      gain.connect(audio.destination);
      oscillator.start(start);
      oscillator.stop(start + 0.26);
      if (index === 2) oscillator.onended = () => void audio.close();
    });
  } catch (error) {
    console.error("Could not play new-order alert.", error);
  }
}

function decodeApplicationServerKey(key: string) {
  const padded = `${key}${"=".repeat((4 - key.length % 4) % 4)}`;
  const binary = atob(padded.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function subscribeToPush(url: string, token: string, tracking?: { id: string; token: string }) {
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
    throw new Error("هذا المتصفح لا يدعم إشعارات الخلفية.");
  }
  const { publicKey, configured } = await request<PushSubscriptionResponse>("/api/notifications/vapid-public-key");
  if (!configured || !publicKey) throw new Error("إشعارات الخلفية غير مهيأة على الخادم. اطلب من المدير إضافة مفاتيح VAPID.");
  const permission = await Notification.requestPermission();
  if (permission !== "granted") throw new Error("لم تسمح بإشعارات التطبيق. فعّلها من إعدادات المتصفح.");
  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: decodeApplicationServerKey(publicKey) });
  const endpoint = tracking ? `/api/orders/${tracking.id}/push-subscription` : url;
  const subscriptionHeaders: Record<string, string> = {};
  if (tracking) subscriptionHeaders["X-Tracking-Token"] = tracking.token;
  await request(endpoint, { method: "POST", headers: subscriptionHeaders, body: JSON.stringify(subscription.toJSON()) }, tracking ? undefined : token);
}

function App() {
  const [route, setRoute] = useState(window.location.pathname);
  const [session, setSession] = useState<StaffSession | null>(getStoredSession);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const appTarget = route.startsWith("/driver") ? "driver" : route.startsWith("/admin") ? "admin" : "customer";
  const [brand, setBrand] = useState({ storeName: initialSettings.storeName, logoUrl: "" });
  const [deferredPrompt, setDeferredPrompt] = useState<InstallPromptEvent | null>(null);
  const [manifestVersion, setManifestVersion] = useState(0);

  useEffect(() => {
    const changeRoute = () => setRoute(window.location.pathname);
    window.addEventListener("popstate", changeRoute);
    return () => window.removeEventListener("popstate", changeRoute);
  }, []);
  useEffect(() => {
    const updateBrand = (settings?: typeof brand) => {
      if (settings) { setBrand(settings); return; }
      void request<{ settings: typeof brand }>("/api/settings/public").then((data) => setBrand(data.settings))
        .catch((e) => console.error("Could not load store branding.", e));
    };
    const onBrandUpdate = (event: Event) => {
      updateBrand((event as CustomEvent<typeof brand>).detail);
      setManifestVersion((version) => version + 1);
    };
    updateBrand();
    window.addEventListener("store-brand-updated", onBrandUpdate);
    return () => window.removeEventListener("store-brand-updated", onBrandUpdate);
  }, []);
  useEffect(() => {
    const manifestLink = document.querySelector<HTMLLinkElement>("#app-manifest");
    if (manifestLink) manifestLink.href = `${API}/api/apps/manifest/${appTarget}?v=${manifestVersion}`;
  }, [appTarget, manifestVersion]);
  useEffect(() => {
    const onInstallPrompt = (event: Event) => {
      event.preventDefault();
      setDeferredPrompt(event as InstallPromptEvent);
    };
    const onInstalled = () => setDeferredPrompt(null);
    window.addEventListener("beforeinstallprompt", onInstallPrompt);
    window.addEventListener("appinstalled", onInstalled);
    if ("serviceWorker" in navigator) {
      void navigator.serviceWorker.register("/sw.js").catch((registrationError: unknown) => {
        console.error("Could not register the app service worker.", registrationError);
      });
    }
    return () => {
      window.removeEventListener("beforeinstallprompt", onInstallPrompt);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);
  useEffect(() => {
    const themeColor = document.querySelector('meta[name="theme-color"]');
    themeColor?.setAttribute("content", appTarget === "driver" ? "#24659a" : appTarget === "admin" ? "#6752a2" : "#167c61");
    document.title = appTarget === "driver" ? `مندوب ${brand.storeName}` : appTarget === "admin" ? `إدارة ${brand.storeName}` : `${brand.storeName} | طلباتك على راحتك`;
  }, [appTarget, brand.storeName]);
  const go = (to: string) => {
    window.history.pushState({}, "", to);
    setRoute(to);
    setMenuOpen(false);
    setError("");
    setNotice("");
  };
  const login = async (email: string, password: string) => {
    const data = await request<StaffSession>("/api/auth/login", { method: "POST", body: JSON.stringify({ email, password }) });
    localStorage.setItem("staff-session", JSON.stringify(data));
    setSession(data);
    go(data.user.role === "DRIVER" ? "/driver" : "/admin");
  };
  const logout = () => {
    localStorage.removeItem("staff-session");
    setSession(null);
    go("/");
  };
  const installApp = async () => {
    if (!deferredPrompt) {
      setNotice("للتثبيت: افتح قائمة المتصفح ثم اختر «إضافة إلى الشاشة الرئيسية» أو «تثبيت التطبيق».");
      return;
    }
    try {
      await deferredPrompt.prompt();
      const choice = await deferredPrompt.userChoice;
      setDeferredPrompt(null);
      if (choice.outcome === "accepted") setNotice("بدأ تثبيت التطبيق على جهازك.");
    } catch (installError) {
      setError(installError instanceof Error ? installError.message : "تعذر بدء تثبيت التطبيق.");
    }
  };
  const shellTitle = route.startsWith("/driver") ? "لوحة المندوب" : route.startsWith("/admin") ? "إدارة الطلبات" : "اطلب الآن";
  return (
    <div className="app-shell">
      <header className="topbar">
        <button className="brand" onClick={() => go("/")} aria-label="الصفحة الرئيسية">
          <span className="brand-mark">{brand.logoUrl ? <img src={brand.logoUrl} alt="" /> : <ShoppingBasket size={22} />}</span>
          <span><b>{brand.storeName}</b><small>{shellTitle}</small></span>
        </button>
        <button className="menu-toggle icon-button" onClick={() => setMenuOpen((open) => !open)} aria-label="القائمة"><Menu size={21} /></button>
        <nav className={menuOpen ? "nav-links open" : "nav-links"}>
          <button onClick={() => go("/c")}>اطلب الآن</button>
          <button onClick={() => go("/admin")}>الإدارة</button>
          <button onClick={() => go("/driver")}>المندوب</button>
          {session && <button className="nav-logout" onClick={logout}>تسجيل الخروج</button>}
        </nav>
        <button className="button secondary install-app-button" onClick={() => void installApp()}><Smartphone size={16} /> تثبيت التطبيق</button>
      </header>
      <main className="page-wrap">
        {error && <div className="toast error-toast" role="alert"><X size={17} />{error}<button onClick={() => setError("")}>إغلاق</button></div>}
        {notice && <div className="toast success-toast" role="status"><Check size={17} />{notice}<button onClick={() => setNotice("")}>إغلاق</button></div>}
        {route.startsWith("/admin") ? (
          session && session.user.role !== "DRIVER"
            ? <AdminPage session={session} setError={setError} setNotice={setNotice} logout={logout} onInstall={installApp} />
            : <LoginPage heading="دخول الإدارة" onLogin={login} setError={setError} />
        ) : route.startsWith("/driver") ? (
          session?.user.role === "DRIVER"
            ? <DriverPage session={session} setError={setError} setNotice={setNotice} />
            : <LoginPage heading="دخول المندوب" onLogin={login} setError={setError} />
        ) : <CustomerPage setError={setError} setNotice={setNotice} />}
      </main>
      <footer className="footer"><span>خدمة طلبات {brand.storeName}</span><span>نخدمك بكل محبة <span aria-hidden="true">✦</span></span></footer>
    </div>
  );
}

function LoginPage({ heading, onLogin, setError }: { heading: string; onLogin: (email: string, password: string) => Promise<void>; setError: (message: string) => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault(); setBusy(true);
    try { await onLogin(email, password); } catch (e) { setError(e instanceof Error ? e.message : "تعذر تسجيل الدخول."); } finally { setBusy(false); }
  };
  return <section className="login-layout">
    <div className="login-art">
      <div className="art-orbit orbit-one" /><div className="art-orbit orbit-two" />
      <span className="art-basket"><ShoppingBasket size={68} strokeWidth={1.5} /></span>
      <span className="art-leaf leaf-one">✦</span><span className="art-leaf leaf-two">✳</span>
      <p>كل طلب.. يوصل بمحبة</p>
    </div>
    <form className="login-card" onSubmit={(event) => void submit(event)}>
      <span className="eyebrow">أهلاً بعودتك</span><h1>{heading}</h1>
      <p className="muted">سجّل دخولك لمتابعة الطلبات وإدارتها.</p>
      <label>البريد الإلكتروني<input type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@example.com" dir="ltr" /></label>
      <label>كلمة المرور<input type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} placeholder="••••••••••" dir="ltr" /></label>
      <button className="button primary wide" disabled={busy}>{busy ? "جارٍ الدخول…" : "تسجيل الدخول"}<ArrowLeft size={17} /></button>
    </form>
  </section>;
}

function MapInteraction({ location, onChoose }: { location: { latitude: number; longitude: number } | null; onChoose: (point: { latitude: number; longitude: number }) => void }) {
  const map = useMap();
  useEffect(() => {
    if (location) map.setView([location.latitude, location.longitude], Math.max(map.getZoom(), 14));
  }, [location?.latitude, location?.longitude, map]);
  useMapEvents({ click: ({ latlng }) => onChoose({ latitude: latlng.lat, longitude: latlng.lng }) });
  return location ? <Marker position={[location.latitude, location.longitude]} icon={locationIcon} /> : null;
}

function LocationPicker({ location, onChoose }: { location: { latitude: number; longitude: number } | null; onChoose: (point: { latitude: number; longitude: number }) => void }) {
  return <div className="location-picker">
    <MapContainer center={location ? [location.latitude, location.longitude] : [24.7136, 46.6753]} zoom={location ? 14 : 11} scrollWheelZoom>
      <TileLayer attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png" />
      <MapInteraction location={location} onChoose={onChoose} />
    </MapContainer>
    <small>{location ? `الموقع المحدد: ${location.latitude.toFixed(5)}, ${location.longitude.toFixed(5)}` : "اضغط على الخريطة لتحديد موقع التوصيل."}</small>
  </div>;
}

function ProfileDialog({ required, form, setForm, location, setLocation, onSave, onClose, setError }: {
  required: boolean;
  form: { customerName: string; customerPhone: string; address: string };
  setForm: (form: { customerName: string; customerPhone: string; address: string }) => void;
  location: { latitude: number; longitude: number } | null;
  setLocation: (point: { latitude: number; longitude: number } | null) => void;
  onSave: (event: FormEvent) => void;
  onClose: () => void;
  setError: (message: string) => void;
}) {
  const useCurrentLocation = () => {
    if (!navigator.geolocation) { setError("المتصفح لا يدعم تحديد الموقع. اختر موقعك على الخريطة."); return; }
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => setLocation({ latitude: coords.latitude, longitude: coords.longitude }),
      (error) => setError(error.code === error.PERMISSION_DENIED ? "اسمح باستخدام الموقع أو اختره مباشرة على الخريطة." : "تعذر تحديد موقعك. اختره من الخريطة."),
      { enableHighAccuracy: true, timeout: 15_000, maximumAge: 60_000 }
    );
  };
  return <div className="profile-overlay">
    <form className="profile-dialog" onSubmit={onSave}>
      <div className="section-heading"><span className="step-number pale"><UserRound size={18} /></span><div><h2>{required ? "أهلاً بك! عرّفنا عليك" : "بياناتك وموقع التوصيل"}</h2><p className="muted">نحفظ الاسم والجوال والموقع على هذا الجهاز لاستخدامها في طلباتك القادمة.</p></div>
        {!required && <button type="button" className="icon-button" onClick={onClose} aria-label="إغلاق"><X size={17} /></button>}
      </div>
      <div className="profile-fields"><label>الاسم<input required minLength={2} maxLength={100} value={form.customerName} onChange={(e) => setForm({ ...form, customerName: e.target.value })} /></label>
        <label>رقم الجوال<input required minLength={5} maxLength={40} inputMode="tel" value={form.customerPhone} onChange={(e) => setForm({ ...form, customerPhone: e.target.value })} /></label>
        <label className="full-width">وصف العنوان أو معلم قريب <span className="optional">اختياري</span><input maxLength={500} value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} placeholder="الحي، الشارع، رقم المبنى" /></label>
      </div>
      <LocationPicker location={location} onChoose={setLocation} />
      <div className="profile-actions"><button type="button" className="button secondary" onClick={useCurrentLocation}><MapPin size={16} /> استخدم موقعي الحالي</button><button className="button primary" disabled={!location}><Check size={16} /> حفظ بياناتي</button></div>
    </form>
  </div>;
}

function NotificationsCenter({ sessionToken, tracking, setError, setNotice }: {
  sessionToken?: string;
  tracking?: { id: string; token: string } | null;
  setError: (message: string) => void;
  setNotice: (message: string) => void;
}) {
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [open, setOpen] = useState(false);
  const [pushEnabled, setPushEnabled] = useState(false);
  const seenNotificationIds = useRef<Set<string> | null>(null);
  const identity = sessionToken ? `staff:${sessionToken}` : tracking ? `customer:${tracking.id}:${tracking.token}` : "";
  const loadNotifications = useCallback(async () => {
    if (!identity) { setNotifications([]); return; }
    const url = sessionToken
      ? "/api/notifications"
      : `/api/orders/${tracking!.id}/notifications?token=${encodeURIComponent(tracking!.token)}`;
    const data = await request<{ notifications: AppNotification[] }>(url, {}, sessionToken);
    setNotifications(data.notifications);
  }, [identity, sessionToken, tracking?.id, tracking?.token]);

  useEffect(() => {
    if (!identity) return;
    let active = true;
    const refresh = async () => {
      try {
        const url = sessionToken
          ? "/api/notifications"
          : `/api/orders/${tracking!.id}/notifications?token=${encodeURIComponent(tracking!.token)}`;
        const data = await request<{ notifications: AppNotification[] }>(url, {}, sessionToken);
        if (!active) return;
        const previous = seenNotificationIds.current;
        const unseen = previous ? data.notifications.filter((notification) => !previous.has(notification.id)) : [];
        seenNotificationIds.current = new Set(data.notifications.map((notification) => notification.id));
        if (unseen.length && document.visibilityState === "visible") {
          playOrderAlert();
          if ("Notification" in window && Notification.permission === "granted" && "serviceWorker" in navigator) {
            const registration = await navigator.serviceWorker.ready;
            await Promise.all(unseen.map((notification) => registration.showNotification(notification.title, {
              body: notification.body,
              icon: "/icons/admin-192.png",
              tag: notification.id,
              requireInteraction: true,
              data: { url: notification.url }
            })));
          }
        }
        setNotifications(data.notifications);
      } catch (error) {
        if (active) setError(error instanceof Error ? error.message : "تعذر تحميل الإشعارات.");
      }
    };
    void refresh();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, 20_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [identity, sessionToken, tracking?.id, tracking?.token, setError]);

  useEffect(() => {
    if (!identity || !("serviceWorker" in navigator)) return;
    let active = true;
    void navigator.serviceWorker.ready.then(async (registration) => {
      const subscription = await registration.pushManager.getSubscription();
      if (active) setPushEnabled(Boolean(subscription));
    }).catch((error: unknown) => {
      console.error("Could not inspect notification subscription.", error);
    });
    return () => { active = false; };
  }, [identity]);

  const enablePush = async () => {
    try {
      playOrderAlert();
      await subscribeToPush("/api/push-subscriptions/staff", sessionToken || "", tracking || undefined);
      setPushEnabled(true);
      setNotice("تم تفعيل الإشعارات. ستصلك حتى عند إغلاق التطبيق، حسب إعدادات جهازك.");
      await loadNotifications();
    } catch (error) {
      setError(error instanceof Error ? error.message : "تعذر تفعيل الإشعارات.");
    }
  };
  const markRead = async (notification: AppNotification) => {
    if (notification.readAt || !identity) return;
    try {
      const url = sessionToken
        ? `/api/notifications/${notification.id}/read`
        : `/api/orders/${tracking!.id}/notifications/${notification.id}/read`;
      await request(url, {
        method: "POST",
        headers: tracking && !sessionToken ? { "X-Tracking-Token": tracking.token } : {}
      }, sessionToken);
      setNotifications((current) => current.map((item) => item.id === notification.id ? { ...item, readAt: new Date().toISOString() } : item));
    } catch (error) { setError(error instanceof Error ? error.message : "تعذر تحديث الإشعار."); }
  };
  if (!identity) return null;
  const unreadCount = notifications.filter((notification) => !notification.readAt).length;
  return <div className="notification-center">
    <button className="button secondary notification-toggle" aria-label="الإشعارات" onClick={() => setOpen((value) => !value)}>
      <Bell size={16} /> الإشعارات{unreadCount > 0 && <span className="notification-count">{unreadCount.toLocaleString("ar")}</span>}
    </button>
    {open && <section className="card notification-popover">
      <div className="notification-popover-head"><b>الإشعارات</b><button type="button" className="quiet-button" onClick={() => void enablePush()}>{pushEnabled ? "تحديث الاشتراك" : "تفعيل إشعارات الخلفية"}</button></div>
      {notifications.length ? notifications.map((notification) => <button key={notification.id} className={`notification-item ${notification.readAt ? "" : "unread"}`} onClick={() => { void (async () => { await markRead(notification); window.location.assign(notification.url); })(); }}>
        <b>{notification.title}</b><span>{notification.body}</span><time>{new Date(notification.createdAt).toLocaleString("ar")}</time>
      </button>) : <p className="notification-empty">لا توجد إشعارات حتى الآن.</p>}
      <small className="notification-help">{pushEnabled ? "إشعارات الخلفية مفعلة لهذا الجهاز." : "اسمح بالإشعارات لتصل حتى عند إغلاق التطبيق."}</small>
    </section>}
  </div>;
}

function OrderPhotoGallery({ orderId, photos, token, setError, trackingToken }: {
  orderId: string;
  photos: NonNullable<Order["photos"]>;
  token: string;
  setError: (message: string) => void;
  trackingToken?: string;
}) {
  const [images, setImages] = useState<Record<string, string>>({});
  const [failed, setFailed] = useState<Record<string, boolean>>({});
  const setErrorRef = useRef(setError);
  setErrorRef.current = setError;
  const photoKey = photos.map((photo) => photo.id).join(",");
  useEffect(() => {
    let cancelled = false;
    const urls: string[] = [];
    setImages({});
    setFailed({});
    void Promise.all(photos.map(async (photo) => {
      try {
        const headers: Record<string, string> = trackingToken
          ? { "X-Tracking-Token": trackingToken }
          : { Authorization: `Bearer ${token}` };
        const response = await fetch(`${API}/api/orders/${orderId}/photos/${photo.id}`, { headers });
        if (!response.ok) {
          const data = await response.json().catch(() => ({})) as { error?: string };
          throw new Error(data.error || "تعذر تحميل صورة المنتج.");
        }
        const blob = await response.blob();
        if (!blob.type.startsWith("image/")) throw new Error("استجابة صورة المنتج ليست ملف صورة صالحاً.");
        const url = URL.createObjectURL(blob);
        urls.push(url);
        return [photo.id, url] as const;
      } catch (error) {
        if (!cancelled) {
          setFailed((current) => ({ ...current, [photo.id]: true }));
          setErrorRef.current(error instanceof Error ? error.message : "تعذر تحميل صورة المنتج.");
        }
        return null;
      }
    })).then((entries) => {
      if (!cancelled) setImages(Object.fromEntries(entries.filter((entry): entry is readonly [string, string] => entry !== null)));
      else urls.forEach((url) => URL.revokeObjectURL(url));
    });
    return () => { cancelled = true; urls.forEach((url) => URL.revokeObjectURL(url)); };
  }, [orderId, photoKey, token, trackingToken]);
  if (!photos.length) return null;
  return <div className="order-photo-gallery">{photos.map((photo) => <figure key={photo.id}>
    {images[photo.id] ? <a href={images[photo.id]} target="_blank" rel="noreferrer"><img src={images[photo.id]} alt={photo.caption} /></a> : <span className={`photo-loading ${failed[photo.id] ? "photo-failed" : ""}`}>{failed[photo.id] ? "تعذر عرض الصورة" : <ImagePlus size={18} />}</span>}
    <figcaption>{photo.sender === "STAFF" ? "من المتجر · " : ""}{photo.caption}</figcaption>
  </figure>)}</div>;
}

function CustomerPage({ setError, setNotice }: { setError: (message: string) => void; setNotice: (message: string) => void }) {
  const [profile, setProfile] = useState<CustomerProfile | null>(getStoredProfile);
  const [profileOpen, setProfileOpen] = useState(() => !getStoredProfile());
  const [profileForm, setProfileForm] = useState(() => {
    const stored = getStoredProfile();
    return { customerName: stored?.customerName || "", customerPhone: stored?.customerPhone || "", address: stored?.address || "" };
  });
  const [profileLocation, setProfileLocation] = useState<{ latitude: number; longitude: number } | null>(() => {
    const stored = getStoredProfile();
    return stored ? { latitude: stored.latitude, longitude: stored.longitude } : null;
  });
  const [form, setForm] = useState({ rawText: "", address: profile?.address || "", notes: "" });
  const [photos, setPhotos] = useState<PhotoAttachment[]>([]);
  const [tracking, setTracking] = useState<{ id: string; token: string } | null>(() => {
    try { return JSON.parse(localStorage.getItem("customer-order") || "null") as { id: string; token: string } | null; } catch { return null; }
  });
  const [order, setOrder] = useState<Order | null>(null);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [trackingError, setTrackingError] = useState("");
  const [storeSettings, setStoreSettings] = useState({ storeName: initialSettings.storeName, currency: initialSettings.currency, logoUrl: "" });
  const parsedItems = useMemo(() => form.rawText.split(/[\n،,]+/).map((s) => s.trim()).filter(Boolean), [form.rawText]);
  const quoteExpired = Boolean(order?.quoteExpiresAt && new Date(order.quoteExpiresAt).getTime() <= Date.now());
  const saveProfile = (event: FormEvent) => {
    event.preventDefault();
    if (!profileLocation) { setError("حدد موقع التوصيل على الخريطة قبل الحفظ."); return; }
    const saved = { ...profileForm, ...profileLocation };
    localStorage.setItem("customer-profile", JSON.stringify(saved));
    setProfile(saved); setForm((current) => ({ ...current, address: saved.address }));
    setProfileOpen(false); setNotice("تم حفظ بياناتك وموقعك لهذا الجهاز.");
  };
  const openProfile = () => {
    setProfileForm({ customerName: profile?.customerName || "", customerPhone: profile?.customerPhone || "", address: profile?.address || "" });
    setProfileLocation(profile ? { latitude: profile.latitude, longitude: profile.longitude } : null);
    setProfileOpen(true);
  };
  const addPhotos = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files || []);
    event.target.value = "";
    if (photos.length + files.length > 3) { setError("يمكن إرفاق ثلاث صور كحد أقصى لكل طلب."); return; }
    try {
      const attachments = await Promise.all(files.map(async (file, index) => ({
        caption: file.name.replace(/\.[^.]+$/, "").slice(0, 100) || `صنف ${photos.length + index + 1}`,
        dataUrl: await resizeImage(file)
      })));
      setPhotos((current) => [...current, ...attachments]);
    } catch (e) { setError(e instanceof Error ? e.message : "تعذر تجهيز الصورة."); }
  };

  useEffect(() => {
    void request<{ settings: typeof storeSettings }>("/api/settings/public")
      .then((data) => setStoreSettings(data.settings))
      .catch((e) => setError(e instanceof Error ? e.message : "تعذر تحميل إعدادات المتجر."));
  }, [setError]);
  const refresh = useCallback(async (manual = false) => {
    if (!tracking) return;
    if (manual) setRefreshing(true);
    try {
      const data = await request<{ order: Order }>(`/api/orders/${tracking.id}/track?token=${encodeURIComponent(tracking.token)}`);
      setOrder(data.order);
      setTrackingError("");
    } catch (e) {
      const message = e instanceof Error ? e.message : "تعذر تحديث الطلب.";
      setTrackingError("تعذر تحديث حالة الطلب. اضغط زر التحديث لإعادة المحاولة.");
      if (manual) setError(message);
    } finally { if (manual) setRefreshing(false); }
  }, [tracking, setError]);
  useEffect(() => {
    if (!tracking) return;
    void refresh();
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void refresh(); }, document.visibilityState === "visible" ? 20_000 : 60_000);
    return () => window.clearInterval(timer);
  }, [tracking, refresh]);

  const submit = async (event: FormEvent) => {
    event.preventDefault(); setBusy(true);
    try {
      if (!profile) throw new Error("أكمل بياناتك وموقع التوصيل أولاً.");
      const result = await request<{ order: Order; trackingToken: string }>("/api/orders", { method: "POST", body: JSON.stringify({
        ...form, customerName: profile.customerName, customerPhone: profile.customerPhone,
        latitude: profile.latitude, longitude: profile.longitude, photos
      }) });
      const next = { id: result.order.id, token: result.trackingToken };
      setTracking(next); localStorage.setItem("customer-order", JSON.stringify(next)); setOrder(result.order);
      setForm({ rawText: "", address: profile.address, notes: "" }); setPhotos([]);
      setNotice("وصل طلبك! سنرسل لك الأسعار بعد تجهيزها.");
    } catch (e) { setError(e instanceof Error ? e.message : "تعذر إرسال الطلب."); } finally { setBusy(false); }
  };
  const customerAction = async (action: "approve" | "change" | "cancel") => {
    if (!tracking) return;
    if (action === "cancel" && !window.confirm("هل تريد إلغاء هذا الطلب؟")) return;
    try {
      const data = await request<{ order: Order }>(`/api/orders/${tracking.id}/customer-action`, {
        method: "POST", headers: { "X-Tracking-Token": tracking.token },
        body: JSON.stringify({ action })
      });
      setOrder(data.order);
      setNotice(action === "approve" ? "تم تأكيد الأسعار، بدأنا تجهيز طلبك." : action === "change" ? "وصل طلب التعديل إلى المستلم." : "تم إلغاء الطلب.");
    } catch (e) { setError(e instanceof Error ? e.message : "تعذر تنفيذ الطلب."); }
  };
  return <div className="customer-layout">
    <section className="hero-panel">
      <div className="hero-copy"><span className="eyebrow light-eyebrow">احتياجاتك على راحتك</span>
        <h1>{storeSettings.storeName}<br /><em>اكتب طلبك، والباقي علينا.</em></h1>
        <p>أرسل قائمتك كما تحب. نجهزها ونسعّرها لك قبل ما نعتمد أي شيء.</p>
        <div className="hero-points"><span><CheckCircle2 size={17} /> أسعار واضحة قبل التأكيد</span><span><Truck size={18} /> توصيل لباب البيت</span></div>
      </div>
      <div className={`hero-art ${storeSettings.logoUrl ? "has-store-logo" : ""}`}><div className="sun-disc" />{storeSettings.logoUrl ? <img className="store-logo" src={storeSettings.logoUrl} alt={storeSettings.storeName} /> : <><span className="hero-emoji">🥬</span><span className="hero-emoji second">🍊</span></>}<span className="hero-sticker">طازج<br />كل يوم</span></div>
      <div className="hero-wave" />
    </section>
    <div className="customer-columns">
      <section className="card order-form-card">
        <div className="section-heading"><span className="step-number">١</span><div><h2>وش نجيب لك؟</h2><p className="muted">اكتب الأصناف والكميات في السطر، كل صنف بسطر.</p></div></div>
        <form onSubmit={(event) => void submit(event)}>
          <label>قائمة المشتريات <span className="optional">يمكنك إرفاق صورة بدلاً من كتابة اسم الصنف</span><textarea required={photos.length === 0} minLength={photos.length ? 0 : 2} maxLength={5000} rows={5} value={form.rawText} onChange={(e) => setForm({ ...form, rawText: e.target.value })} placeholder={"مثال:\nحليب كامل الدسم ٢ لتر\nخبز بر ٢\nطماطم كيلو"} /></label>
          {parsedItems.length > 0 && <div className="parsed-chips">{parsedItems.slice(0, 6).map((item, i) => <span key={`${i}-${item}`}><Check size={12} />{item}</span>)}{parsedItems.length > 6 && <span>+{parsedItems.length - 6}</span>}</div>}
          <div className="photo-upload">
            <label className="button secondary photo-pick"><ImagePlus size={16} /> إرفاق صورة منتج <input type="file" accept="image/*" capture="environment" multiple onChange={(event) => void addPhotos(event)} disabled={photos.length >= 3} /></label>
            <small>حتى ٣ صور، ويتم تصغيرها قبل الإرسال.</small>
          </div>
          {photos.length > 0 && <div className="attachment-list">{photos.map((photo, index) => <div className="attachment-row" key={`${index}-${photo.caption}`}><img src={photo.dataUrl} alt={photo.caption} /><input aria-label="وصف المنتج المصور" value={photo.caption} maxLength={160} onChange={(e) => setPhotos(photos.map((item, i) => i === index ? { ...item, caption: e.target.value } : item))} placeholder="وصف المنتج" /><button type="button" className="icon-button remove-item" onClick={() => setPhotos(photos.filter((_, i) => i !== index))} aria-label="حذف الصورة"><X size={15} /></button></div>)}</div>}
          <div className="saved-profile"><span><UserRound size={16} /> {profile?.customerName} · {profile?.customerPhone}</span><button type="button" className="text-button" onClick={openProfile}>تعديل بياناتي وموقعي</button></div>
          <label>عنوان التوصيل لهذا الطلب <span className="optional">اختياري، الموقع محفوظ بالخريطة</span><input maxLength={500} value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} placeholder="الحي، الشارع، رقم المبنى" /></label>
          <label>ملاحظات إضافية <span className="optional">اختياري</span><textarea rows={2} maxLength={1000} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} placeholder="مثال: يفضل الموز الأخضر" /></label>
          <button className="button primary wide" disabled={busy || (!form.rawText.trim() && !photos.length) || !profile}>{busy ? "جارٍ إرسال الطلب…" : "أرسل الطلب"}<Send size={17} /></button>
        </form>
      </section>
      <section className="card track-card">
        <div className="track-header"><div className="section-heading"><span className="step-number pale">٢</span><div><h2>تابع طلبك</h2><p className="muted">تحديث تلقائي مع إمكانية التحديث اليدوي.</p></div></div>
          {tracking && <NotificationsCenter tracking={tracking} setError={setError} setNotice={setNotice} />}
          {tracking && <button className="icon-button refresh-btn" onClick={() => void refresh(true)} title="تحديث الآن"><RefreshCw size={17} className={refreshing ? "spin" : ""} /></button>}
        </div>
        {trackingError && <p className="poll-warning" role="status">{trackingError}</p>}
        {!tracking ? <div className="empty-track"><span className="empty-icon"><PackageCheck size={28} /></span><b>طلبك الجاي يبدأ من هنا</b><p>بعد الإرسال تقدر تتابع التسعير والتوصيل من نفس الصفحة.</p></div> :
          !order ? <div className="empty-track"><span className="spinner" /><b>نبحث عن طلبك…</b></div> :
            <div className="order-progress">
              <div className={`status-banner status-${order.status.toLowerCase()}`}><span className="status-dot" /><div><small>حالة الطلب</small><b>{statuses[order.status]}</b></div><small>{new Date(order.updatedAt).toLocaleTimeString("ar", { hour: "2-digit", minute: "2-digit" })}</small></div>
              <div className="timeline">
                {(["SUBMITTED", "PRICED_PENDING_APPROVAL", "APPROVED_PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"] as OrderStatus[]).map((status) => {
                  const done = order.events?.some((event) => event.status === status);
                  return <div key={status} className={`timeline-step ${done ? "done" : ""} ${order.status === status ? "current" : ""}`}><span>{done ? <Check size={13} /> : <i />}</span><b>{statuses[status]}</b></div>;
                })}
              </div>
              {order.photos?.length ? <OrderPhotoGallery orderId={order.id} photos={order.photos} token="" trackingToken={tracking.token} setError={setError} /> : null}
              {order.status === "PRICED_PENDING_APPROVAL" && order.staffResponseNote && <div className="store-response-note"><b>رسالة من المتجر</b><p>{order.staffResponseNote}</p><small>يمكنك الموافقة على التسعير أو إرسال ملاحظتك للمتجر.</small></div>}
              {order.status === "PRICED_PENDING_APPROVAL" && <>
                <div className="quote-table">
                          <div className="quote-label"><b>تفاصيل التسعير</b><small>{quoteExpired ? "انتهت صلاحية هذا التسعير" : `صالح حتى ${order.quoteExpiresAt ? new Date(order.quoteExpiresAt).toLocaleString("ar") : "—"}`}</small></div>
                          {order.items.map((item, i) => <div className="quote-row" key={item.id || i}><span>{item.name}<small>{item.quantity} × {money(item.unitPrice, storeSettings.currency)}</small></span><b>{money(item.lineTotal, storeSettings.currency)}</b></div>)}
                          <div className="quote-row delivery-row"><span>رسوم التوصيل</span><b>{money(order.deliveryFee, storeSettings.currency)}</b></div>
                          <div className="quote-total"><span>الإجمالي</span><b>{money(order.total, storeSettings.currency)}</b></div>
                </div>
                <div className="customer-actions"><button className="button primary" disabled={quoteExpired} onClick={() => void customerAction("approve")}><Check size={16} /> أوافق وابدأ التجهيز</button>
                          <button className="button secondary" disabled={quoteExpired} onClick={() => { const note = window.prompt("اكتب ملاحظتك أو ما تريد تعديله على السعر أو الصورة:"); if (note?.trim()) { void request<{ order: Order }>(`/api/orders/${tracking.id}/customer-action`, { method: "POST", headers: { "X-Tracking-Token": tracking.token }, body: JSON.stringify({ action: "change", note }) }).then((data) => { setOrder(data.order); setNotice("وصلت ملاحظتك إلى المتجر."); }).catch((e: unknown) => setError(e instanceof Error ? e.message : "تعذر إرسال الملاحظة.")); } }}><ArrowUpRight size={16} /> أرسل ملاحظة</button>
                  <button className="button quiet danger" onClick={() => void customerAction("cancel")}><X size={16} /> إلغاء</button>
                </div>
              </>}
              {order.status === "OUT_FOR_DELIVERY" && <div className="driver-note"><Truck size={17} /> المندوب في طريقه إليك{order.assignedDriver?.name ? ` — ${order.assignedDriver.name}` : ""}</div>}
              {order.status === "DELIVERED" && <div className="driver-note delivered-note"><CheckCircle2 size={17} /> تم تسليم طلبك، بالعافية! ({order.collectionMethod === "CASH" ? "كاش" : "تحويل"})</div>}
              {order.customerChangeNote && order.status === "SUBMITTED" && <div className="change-note"><ArrowDownLeft size={15} /> طلب التعديل: {order.customerChangeNote}</div>}
              <button className="button text-button" onClick={() => { localStorage.removeItem("customer-order"); setTracking(null); setOrder(null); }}>إخفاء الطلب من هذا الجهاز</button>
            </div>}
      </section>
    </div>
    <div className="customer-footnote"><span><Clock3 size={15} /> ما نعتمد أي طلب إلا بعد موافقتك على السعر.</span><span>نقبل الكاش والتحويل عند الاستلام.</span></div>
    {profileOpen && <ProfileDialog required={!profile} form={profileForm} setForm={setProfileForm} location={profileLocation} setLocation={setProfileLocation} onSave={saveProfile} onClose={() => setProfileOpen(false)} setError={setError} />}
  </div>;
}

function AdminPage({ session, setError, setNotice, logout, onInstall }: {
  session: StaffSession;
  setError: (message: string) => void;
  setNotice: (message: string) => void;
  logout: () => void;
  onInstall: () => Promise<void>;
}) {
  const [orders, setOrders] = useState<Order[]>([]);
  const [drivers, setDrivers] = useState<DriverAccount[]>([]);
  const [settings, setSettings] = useState(initialSettings);
  const [selected, setSelected] = useState<string>("");
  const [drafts, setDrafts] = useState<DraftItem[]>([]);
  const [fee, setFee] = useState("10");
  const [staffNote, setStaffNote] = useState("");
  const [staffPhotos, setStaffPhotos] = useState<PhotoAttachment[]>([]);
  const [sendingStaffResponse, setSendingStaffResponse] = useState(false);
  const [tab, setTab] = useState<"orders" | "history" | "drivers" | "customers" | "settings" | "apps">("orders");
  const [loading, setLoading] = useState(false);
  const [soundEnabled, setSoundEnabled] = useState(() => localStorage.getItem("order-alert-sound") === "on");

  const loadSettings = useCallback(async () => {
    try {
      const data = await request<{ settings: Record<string, string> }>("/api/admin/settings", {}, session.token);
      setSettings({ ...initialSettings, ...data.settings });
    } catch (e) { setError(e instanceof Error ? e.message : "تعذر تحميل إعدادات المتجر."); }
  }, [session.token, setError]);
  useEffect(() => { void loadSettings(); }, [loadSettings]);

  const refresh = useCallback(async (manual = false) => {
    if (manual) setLoading(true);
    try {
      const [orderData, driverData] = await Promise.all([
        request<{ orders: Order[] }>("/api/orders", {}, session.token),
        request<{ drivers: typeof drivers }>("/api/admin/drivers", {}, session.token)
      ]);
      setOrders(orderData.orders); setDrivers(driverData.drivers);
      if (!selected && orderData.orders[0]) selectOrder(orderData.orders[0]);
    } catch (e) { setError(e instanceof Error ? e.message : "تعذر تحديث لوحة الإدارة."); } finally { if (manual) setLoading(false); }
  }, [session.token, selected, setError]);
  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void refresh(); }, 20_000);
    return () => window.clearInterval(timer);
  }, [refresh]);
  const pendingCount = orders.filter((o) => o.status === "SUBMITTED").length;
  useEffect(() => {
    const prior = Number(sessionStorage.getItem("pending-count") || 0);
    if (pendingCount > prior) {
      if (soundEnabled) playOrderAlert();
    }
    sessionStorage.setItem("pending-count", String(pendingCount));
  }, [pendingCount, soundEnabled]);
  const toggleAlerts = async () => {
    const enabled = !soundEnabled;
    localStorage.setItem("order-alert-sound", enabled ? "on" : "off");
    setSoundEnabled(enabled);
    if (enabled) playOrderAlert();
  };
  function selectOrder(order: Order) {
    setSelected(order.id);
    const textItems = order.rawText === "منتج/منتجات مرفقة بالصور" ? [] :
      order.rawText.split(/[\n،,]+/).map((name) => name.trim()).filter(Boolean).map((name) => ({ name, quantity: "1", unitPrice: "" }));
    setDrafts(order.items.length ? order.items.map((item) => ({ name: item.name, quantity: item.quantity, unitPrice: String(item.unitPrice) })) :
      [...textItems, ...(order.photos || []).filter((photo) => photo.sender === "CUSTOMER").map((photo) => ({ name: photo.caption, quantity: "1", unitPrice: "" }))]);
    setFee(String(order.deliveryFee || settings.deliveryFee));
    setStaffNote(order.staffResponseNote || "");
    setStaffPhotos([]);
  }
  const activeOrder = orders.find((o) => o.id === selected);
  const savePrice = async () => {
    if (!activeOrder) return;
    try {
      await request(`/api/orders/${activeOrder.id}/price`, { method: "PUT", body: JSON.stringify({
        items: drafts.map((d) => ({ name: d.name, quantity: d.quantity, unitPrice: Number(d.unitPrice) })),
        deliveryFee: Number(fee), quoteValidityHours: Number(settings.quoteValidityHours)
      }) }, session.token);
      setNotice("تم إرسال التسعير إلى العميل."); await refresh(true);
    } catch (e) { setError(e instanceof Error ? e.message : "تعذر حفظ التسعير."); }
  };
  const assignDriver = async (driverId: string) => {
    if (!activeOrder || !driverId) return;
    try {
      await request(`/api/orders/${activeOrder.id}/assign`, { method: "POST", body: JSON.stringify({ driverId }) }, session.token);
      setNotice("تم إسناد الطلب للمندوب."); await refresh(true);
    } catch (e) { setError(e instanceof Error ? e.message : "تعذر إسناد المندوب."); }
  };
  const rejectOrder = async () => {
    if (!activeOrder || !window.confirm("هل تريد رفض هذا الطلب؟")) return;
    try {
      await request(`/api/orders/${activeOrder.id}/reject`, { method: "POST" }, session.token);
      setNotice("تم رفض الطلب."); await refresh(true);
    } catch (e) { setError(e instanceof Error ? e.message : "تعذر رفض الطلب."); }
  };
  const addStaffPhotos = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files || []);
    event.target.value = "";
    if (staffPhotos.length + files.length > 3) { setError("يمكن إرفاق ثلاث صور كحد أقصى في كل رسالة."); return; }
    try {
      const attachments = await Promise.all(files.map(async (file) => ({
        caption: file.name.replace(/\.[^.]+$/, "").slice(0, 100) || "صورة من المتجر",
        dataUrl: await resizeImage(file)
      })));
      setStaffPhotos((current) => [...current, ...attachments]);
    } catch (e) { setError(e instanceof Error ? e.message : "تعذر تجهيز صورة المتجر."); }
  };
  const sendStaffResponse = async () => {
    if (!activeOrder) return;
    setSendingStaffResponse(true);
    try {
      await request(`/api/orders/${activeOrder.id}/staff-response`, {
        method: "POST",
        body: JSON.stringify({ note: staffNote, photos: staffPhotos })
      }, session.token);
      setStaffPhotos([]);
      setNotice("تم إرسال الصورة أو الملاحظة للعميل.");
      await refresh(true);
    } catch (e) { setError(e instanceof Error ? e.message : "تعذر إرسال الرسالة للعميل."); }
    finally { setSendingStaffResponse(false); }
  };
  const saveSettings = async (event: FormEvent) => {
    event.preventDefault();
    try {
      await request("/api/admin/settings", { method: "PUT", body: JSON.stringify(settings) }, session.token);
      window.dispatchEvent(new CustomEvent("store-brand-updated", { detail: { storeName: settings.storeName, logoUrl: settings.logoUrl } }));
      setNotice("تم حفظ الإعدادات.");
    } catch (e) { setError(e instanceof Error ? e.message : "تعذر حفظ الإعدادات."); }
  };
  const adminTabs: Array<[typeof tab, string, ReactNode]> = [
    ["orders", "الطلبات", <ShoppingBasket size={16} />],
    ["history", "سجل الطلبات", <Clock3 size={16} />],
    ["drivers", "حسابات المندوبين", <Truck size={16} />],
    ["settings", "الإعدادات", <Settings2 size={16} />]
  ];
  if (session.user.role === "ADMIN") {
    adminTabs.push(["customers", "حسابات العملاء", <UserRound size={16} />]);
    adminTabs.push(["apps", "تطبيقات الويب", <Smartphone size={16} />]);
  }

  return <div className="admin-page">
    <div className="page-title-row"><div><span className="eyebrow">مساحة العمل</span><h1>صباح الخير، {session.user.name}</h1><p className="muted">إدارة الطلبات والتوصيل من مكان واحد.</p></div>
      <div className="title-actions"><NotificationsCenter sessionToken={session.token} setError={setError} setNotice={setNotice} /><button className="button secondary" onClick={() => void refresh(true)}><RefreshCw size={16} className={loading ? "spin" : ""} /> تحديث</button><button className="button quiet" onClick={logout}>خروج</button></div></div>
    <div className="stats-row"><StatCard icon={<ShoppingBasket />} value={orders.length} label="إجمالي الطلبات" color="green" /><StatCard icon={<Bell />} value={pendingCount} label="بانتظار التسعير" color="orange" /><StatCard icon={<Truck />} value={orders.filter((o) => o.status === "OUT_FOR_DELIVERY").length} label="في التوصيل" color="blue" /><StatCard icon={<CheckCircle2 />} value={orders.filter((o) => o.status === "DELIVERED").length} label="تم تسليمها" color="purple" /></div>
    <div className="admin-tabs" role="tablist">
      {adminTabs.map(([key, title, icon]) =>
        <button key={key} className={tab === key ? "active" : ""} onClick={() => setTab(key)}>{icon}{title}</button>)}
    </div>
    {tab === "orders" && <div className="orders-layout">
      <section className="card inbox-card"><div className="card-head"><div><h2>صندوق الوارد</h2><small>{orders.length} طلب</small></div><button className="notification-btn" onClick={() => void toggleAlerts()}><Bell size={15} /> {soundEnabled ? "إيقاف الصوت" : "تفعيل التنبيهات"}</button></div>
        {orders.length === 0 ? <EmptyState title="الوارد هادئ" body="ستظهر طلبات العملاء هنا بمجرد وصولها." /> :
          <div className="inbox-list">{orders.map((order) => <button key={order.id} className={`inbox-item ${selected === order.id ? "selected" : ""}`} onClick={() => selectOrder(order)}>
            <span className={`avatar ${order.status === "SUBMITTED" ? "avatar-new" : ""}`}>{order.customerName.trim().slice(0, 1)}</span>
            <span className="inbox-content"><b>{order.customerName}</b><small>{order.rawText.slice(0, 48)}</small><span className={`mini-status ${order.status === "SUBMITTED" ? "mini-new" : ""}`}>{statuses[order.status]}</span></span>
            <time>{new Date(order.createdAt).toLocaleTimeString("ar", { hour: "2-digit", minute: "2-digit" })}</time></button>)}</div>}
      </section>
      <section className="card detail-card">
        {!activeOrder ? <EmptyState title="اختر طلباً" body="اختر طلباً من صندوق الوارد لعرض التفاصيل." /> : <>
          <div className="order-detail-head"><div><span className="eyebrow">تفاصيل الطلب</span><h2>{activeOrder.customerName}</h2><span className="muted">{activeOrder.customerPhone}</span></div><span className={`status-pill pill-${activeOrder.status.toLowerCase()}`}>{statuses[activeOrder.status]}</span></div>
          <div className="detail-info"><div><MapPin size={16} /><span><b>العنوان</b><small>{activeOrder.address}{typeof activeOrder.latitude === "number" && typeof activeOrder.longitude === "number" ? ` · ${activeOrder.latitude.toFixed(5)}, ${activeOrder.longitude.toFixed(5)}` : ""}</small></span><a target="_blank" rel="noreferrer" href={mapLink(activeOrder)}>افتح الموقع <ArrowUpRight size={13} /></a></div>
            <div><ShoppingBasket size={16} /><span><b>الطلب النصي</b><small>{activeOrder.rawText}</small></span></div>
            {activeOrder.notes && <div><Menu size={16} /><span><b>ملاحظات</b><small>{activeOrder.notes}</small></span></div>}
            {activeOrder.customerChangeNote && <div className="change-note"><ArrowDownLeft size={15} /><span><b>طلب تعديل العميل</b><small>{activeOrder.customerChangeNote}</small></span></div>}
          </div>
          {activeOrder.photos?.length ? <OrderPhotoGallery orderId={activeOrder.id} photos={activeOrder.photos} token={session.token} setError={setError} /> : null}
          {["SUBMITTED", "PRICED_PENDING_APPROVAL"].includes(activeOrder.status) && <div className="pricing-editor"><div className="editor-title"><h3>محرر التسعير</h3><span>{drafts.length} أصناف</span></div>
            <div className="price-table"><div className="price-table-head"><span>الصنف</span><span>الكمية</span><span>السعر</span><span /></div>
              {drafts.map((item, index) => <div className="price-row" key={index}><input aria-label="اسم الصنف" value={item.name} onChange={(e) => setDrafts(drafts.map((d, i) => i === index ? { ...d, name: e.target.value } : d))} placeholder="اسم الصنف" />
                <input aria-label="الكمية" value={item.quantity} onChange={(e) => setDrafts(drafts.map((d, i) => i === index ? { ...d, quantity: e.target.value } : d))} placeholder="1" />
                <input aria-label="سعر الوحدة" inputMode="decimal" type="number" min="0" step="0.01" value={item.unitPrice} onChange={(e) => setDrafts(drafts.map((d, i) => i === index ? { ...d, unitPrice: e.target.value } : d))} placeholder="0.00" />
                <button className="icon-button remove-item" onClick={() => setDrafts(drafts.filter((_, i) => i !== index))} aria-label="حذف الصنف"><X size={15} /></button></div>)}
            </div>
            <button className="add-item" onClick={() => setDrafts([...drafts, { name: "", quantity: "1", unitPrice: "" }])}><Plus size={15} /> إضافة صنف</button>
            <div className="fee-row"><label>رسوم التوصيل<input type="number" min="0" step="0.01" value={fee} onChange={(e) => setFee(e.target.value)} /></label>
              <div><small>الإجمالي التقريبي</small><b>{money(drafts.reduce((sum, item) => sum + (Number(item.unitPrice || 0) * (parseFloat(item.quantity) || 1)), 0) + Number(fee || 0), settings.currency)}</b></div></div>
            <button className="button primary wide" onClick={() => void savePrice()}><Send size={16} /> إرسال التسعير للعميل</button>
            {activeOrder.status === "SUBMITTED" && <button className="button quiet danger wide" onClick={() => void rejectOrder()}><X size={15} /> رفض الطلب</button>}
          </div>}
          {activeOrder.status === "PRICED_PENDING_APPROVAL" && <section className="staff-response-editor">
            <div><h3>صورة أو ملاحظة للعميل</h3><p className="muted">أرسل صورة المنتج أو توضيحاً؛ سيظهر للعميل مع خيارات الموافقة وإرسال ملاحظة.</p></div>
            <label>ملاحظة من المتجر<textarea rows={3} maxLength={1000} value={staffNote} onChange={(event) => setStaffNote(event.target.value)} placeholder="مثال: هذا هو المنتج المتوفر، هل يناسبك؟" /></label>
            <label className="button secondary photo-pick"><ImagePlus size={16} /> إرفاق صورة للعميل<input type="file" accept="image/*" capture="environment" multiple onChange={(event) => void addStaffPhotos(event)} disabled={staffPhotos.length >= 3} /></label>
            {staffPhotos.length > 0 && <div className="attachment-list">{staffPhotos.map((photo, index) => <div className="attachment-row" key={`${index}-${photo.caption}`}><img src={photo.dataUrl} alt={photo.caption} /><input aria-label="وصف الصورة المرسلة للعميل" maxLength={160} value={photo.caption} onChange={(event) => setStaffPhotos((current) => current.map((item, photoIndex) => photoIndex === index ? { ...item, caption: event.target.value } : item))} /><button type="button" className="icon-button remove-item" onClick={() => setStaffPhotos((current) => current.filter((_, photoIndex) => photoIndex !== index))} aria-label="إزالة الصورة"><X size={15} /></button></div>)}</div>}
            <button type="button" className="button primary wide" disabled={sendingStaffResponse || (!staffNote.trim() && staffPhotos.length === 0)} onClick={() => void sendStaffResponse()}><Send size={16} /> {sendingStaffResponse ? "جارٍ الإرسال…" : "إرسال للعميل"}</button>
          </section>}
          {activeOrder.status === "APPROVED_PREPARING" && <div className="assign-panel"><div><h3>جاهز للتوصيل</h3><p className="muted">عيّن مندوباً لإرسال الطلب للتوصيل.</p></div><label>اختيار المندوب<select value={activeOrder.assignedDriver?.id || ""} onChange={(e) => void assignDriver(e.target.value)}><option value="">اختر مندوباً…</option>{drivers.filter((d) => d.active).map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}</select></label></div>}
          {["OUT_FOR_DELIVERY", "DELIVERED"].includes(activeOrder.status) && <div className="delivery-summary"><Truck size={18} /><div><b>{activeOrder.assignedDriver?.name || "المندوب"}</b><small>{activeOrder.status === "DELIVERED" ? `تم التحصيل: ${money(activeOrder.collectedAmount || 0, settings.currency)} (${activeOrder.collectionMethod === "CASH" ? "نقداً" : "تحويل"})` : "الطلب خرج للتوصيل"}</small></div></div>}
        </>}
      </section>
    </div>}
    {tab === "history" && <OrdersHistoryPanel token={session.token} canDelete={session.user.role === "ADMIN"} setError={setError} setNotice={setNotice} />}
    {tab === "drivers" && <DriversManagementPanel token={session.token} canManage={session.user.role === "ADMIN"} setError={setError} setNotice={setNotice} />}
    {tab === "customers" && session.user.role === "ADMIN" && <CustomersManagementPanel token={session.token} setError={setError} setNotice={setNotice} />}
    {tab === "settings" && <form className="card settings-form" onSubmit={(e) => void saveSettings(e)}><div className="section-heading"><span className="step-number pale"><Settings2 size={18} /></span><div><h2>إعدادات المتجر</h2><p className="muted">خصص تفاصيل متجرك وطريقة التسعير.</p></div></div>
      <div className="settings-fields"><label>اسم المتجر<input required value={settings.storeName} onChange={(e) => setSettings({ ...settings, storeName: e.target.value })} /></label>
        <label>العملة<input required maxLength={12} value={settings.currency} onChange={(e) => setSettings({ ...settings, currency: e.target.value })} /></label>
        <label>رسوم التوصيل الافتراضية<input type="number" min="0" step="0.01" value={settings.deliveryFee} onChange={(e) => setSettings({ ...settings, deliveryFee: e.target.value })} /></label>
        <label>صلاحية التسعير (ساعة)<input type="number" min="1" max="168" value={settings.quoteValidityHours} onChange={(e) => setSettings({ ...settings, quoteValidityHours: e.target.value })} /></label>
        <label className="full-width">رابط HTTPS للشعار<input value={settings.logoUrl.startsWith("data:") ? "" : settings.logoUrl} onChange={(e) => setSettings({ ...settings, logoUrl: e.target.value })} placeholder="https://example.com/logo.png" dir="ltr" /></label>
        <label className="image-setting">رفع شعار من الجهاز<input type="file" accept="image/*" onChange={(e) => { const file = e.target.files?.[0]; if (!file) return; void resizeImage(file, 512, 70_000).then((logoUrl) => setSettings({ ...settings, logoUrl })).catch((error: unknown) => setError(error instanceof Error ? error.message : "تعذر تجهيز الشعار.")); }} />{settings.logoUrl && <img src={settings.logoUrl} alt="معاينة الشعار" />}</label>
        {session.user.role === "ADMIN" && <>
          <label>اسم تطبيق العميل<input required maxLength={50} value={settings.customerAppName} onChange={(e) => setSettings({ ...settings, customerAppName: e.target.value })} /><small>يظهر عند تثبيت تطبيق الويب.</small></label>
          <label>اسم تطبيق المندوب<input required maxLength={50} value={settings.driverAppName} onChange={(e) => setSettings({ ...settings, driverAppName: e.target.value })} /><small>يظهر عند تثبيت تطبيق الويب.</small></label>
          <label className="image-setting">أيقونة تطبيق العميل<input type="file" accept="image/*" onChange={(e) => { const file = e.target.files?.[0]; if (!file) return; void resizeImage(file, 512, 500_000).then((customerAppIcon) => setSettings({ ...settings, customerAppIcon })).catch((error: unknown) => setError(error instanceof Error ? error.message : "تعذر تجهيز الأيقونة.")); }} />{settings.customerAppIcon && <img src={settings.customerAppIcon} alt="معاينة أيقونة العميل" />}</label>
          <label className="image-setting">أيقونة تطبيق المندوب<input type="file" accept="image/*" onChange={(e) => { const file = e.target.files?.[0]; if (!file) return; void resizeImage(file, 512, 500_000).then((driverAppIcon) => setSettings({ ...settings, driverAppIcon })).catch((error: unknown) => setError(error instanceof Error ? error.message : "تعذر تجهيز الأيقونة.")); }} />{settings.driverAppIcon && <img src={settings.driverAppIcon} alt="معاينة أيقونة المندوب" />}</label>
        </>}</div>
      <button className="button primary"><Check size={16} /> حفظ الإعدادات</button>
    </form>}
    {tab === "apps" && session.user.role === "ADMIN" && <section className="pwa-section">
      <div className="card pwa-intro"><span className="pwa-icon"><Smartphone size={23} /></span><span className="eyebrow">تطبيقات ويب قابلة للتثبيت</span><h2>شارك الواجهة كرابط</h2>
        <p className="muted">لا تحتاج إلى خدمة بناء أو خطة مدفوعة. افتح الرابط على الهاتف وثبّته من قائمة المتصفح؛ تبقى الواجهة متصلة بالموقع المنشور.</p>
        <button className="button primary" onClick={() => void onInstall()}><Smartphone size={16} /> تثبيت لوحة الإدارة</button>
        <small>في iPhone/iPad اختر «مشاركة» ثم «إضافة إلى الشاشة الرئيسية».</small>
      </div>
      <div className="pwa-apps">
        <WebAppCard title={settings.customerAppName} description="إرسال طلبات البقالة ومتابعة التسعير والتوصيل." href="/c" icon={settings.customerAppIcon ? <img className="pwa-custom-icon" src={settings.customerAppIcon} alt="" /> : <ShoppingBasket size={21} />} tone="customer" />
        <WebAppCard title={settings.driverAppName} description="الطلبات المسندة، موقع العميل، وتأكيد التحصيل." href="/driver" icon={settings.driverAppIcon ? <img className="pwa-custom-icon" src={settings.driverAppIcon} alt="" /> : <Truck size={21} />} tone="driver" />
        <WebAppCard title={`${settings.storeName} - الإدارة`} description="تسعير الطلبات وإدارة المناديب وإعدادات المتجر." href="/admin" icon={settings.logoUrl ? <img className="pwa-custom-icon" src={settings.logoUrl} alt="" /> : <Settings2 size={21} />} tone="admin" />
      </div>
    </section>}
  </div>;
}

function OrdersHistoryPanel({ token, canDelete, setError, setNotice }: {
  token: string;
  canDelete: boolean;
  setError: (message: string) => void;
  setNotice: (message: string) => void;
}) {
  const [orders, setOrders] = useState<Order[]>([]);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(1);
  const [total, setTotal] = useState(0);
  const [expandedId, setExpandedId] = useState("");
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => { setQuery(search.trim()); setPage(1); }, 250);
    return () => window.clearTimeout(timer);
  }, [search]);
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ page: String(page) });
      if (query) params.set("q", query);
      if (status) params.set("status", status);
      const data = await request<{ orders: Order[]; total: number; pages: number }>(`/api/admin/orders?${params}`, {}, token);
      setOrders(data.orders); setTotal(data.total); setPages(data.pages);
    } catch (error) {
      setError(error instanceof Error ? error.message : "تعذر تحميل سجل الطلبات.");
    } finally { setLoading(false); }
  }, [page, query, status, token, setError]);
  useEffect(() => { void load(); }, [load]);
  const deleteOrder = async (order: Order) => {
    if (!window.confirm(`حذف الطلب #${order.id.slice(-6)}؟ سيُحذف سجل الأصناف والصور والأحداث، ولا يمكن التراجع.`)) return;
    try {
      await request(`/api/admin/orders/${order.id}`, { method: "DELETE" }, token);
      setNotice("تم حذف سجل الطلب.");
      await load();
    } catch (error) { setError(error instanceof Error ? error.message : "تعذر حذف الطلب."); }
  };
  return <section className="card management-panel">
    <div className="section-heading"><span className="step-number pale"><Clock3 size={18} /></span><div><h2>سجل الطلبات الكامل</h2><p className="muted">{total.toLocaleString("ar")} سجل، مع البحث حسب العميل أو رقم الطلب.</p></div></div>
    <div className="management-filters">
      <label className="search-field"><Search size={16} /><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="اسم العميل أو الجوال أو رقم الطلب" /></label>
      <select aria-label="تصفية حسب الحالة" value={status} onChange={(event) => { setStatus(event.target.value); setPage(1); }}>
        <option value="">كل الحالات</option>{Object.entries(statuses).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
      <button className="button secondary" onClick={() => void load()}><RefreshCw size={15} className={loading ? "spin" : ""} /> تحديث السجل</button>
    </div>
    {orders.length ? <div className="history-list">{orders.map((order) => <article className="history-order" key={order.id}>
      <div className="history-order-head">
        <button className="history-order-summary" onClick={() => setExpandedId(expandedId === order.id ? "" : order.id)}>
          <span><b>{order.customerName}</b><small>{order.customerPhone} · #{order.id.slice(-7)}</small></span>
          <span className={`status-pill pill-${order.status.toLowerCase()}`}>{statuses[order.status]}</span>
          <time>{new Date(order.createdAt).toLocaleString("ar")}</time>
        </button>
        {canDelete && <button className="icon-button danger-icon" aria-label="حذف سجل الطلب" title="حذف الطلب" onClick={() => void deleteOrder(order)}><Trash2 size={16} /></button>}
      </div>
      {expandedId === order.id && <div className="history-order-details">
        <p><b>الطلب:</b> {order.rawText}</p><p><b>العنوان:</b> {order.address}</p>
        <p><b>المبلغ:</b> {money(order.total, "ر.س")} · <b>المندوب:</b> {order.assignedDriver?.name || "—"}</p>
        {order.items.length > 0 && <ul>{order.items.map((item) => <li key={item.id}>{item.name} ({item.quantity}) — {money(item.lineTotal, "ر.س")}</li>)}</ul>}
        {order.photos?.length ? <OrderPhotoGallery orderId={order.id} photos={order.photos} token={token} setError={setError} /> : null}
        {order.events?.map((event, index) => <small className="history-event" key={`${event.status}-${event.createdAt}-${index}`}>{new Date(event.createdAt).toLocaleString("ar")} · {statuses[event.status]}{event.message ? ` — ${event.message}` : ""}</small>)}
      </div>}
    </article>)}</div> : <EmptyState title={loading ? "جارٍ تحميل السجل" : "لا توجد طلبات"} body="غيّر كلمات البحث أو مرشّح الحالة." />}
    <div className="history-pagination"><button className="button secondary" disabled={page <= 1 || loading} onClick={() => setPage((current) => current - 1)}>السابق</button><span>صفحة {page.toLocaleString("ar")} من {Math.max(pages, 1).toLocaleString("ar")}</span><button className="button secondary" disabled={page >= pages || loading} onClick={() => setPage((current) => current + 1)}>التالي</button></div>
  </section>;
}

function DriversManagementPanel({ token, canManage, setError, setNotice }: {
  token: string;
  canManage: boolean;
  setError: (message: string) => void;
  setNotice: (message: string) => void;
}) {
  const [drivers, setDrivers] = useState<DriverAccount[]>([]);
  const [newDriver, setNewDriver] = useState({ name: "", email: "", phone: "", password: "" });
  const [editing, setEditing] = useState<string | null>(null);
  const [editForm, setEditForm] = useState({ name: "", email: "", phone: "", password: "", active: true });
  const [notification, setNotification] = useState({ title: "تحديث من المتجر", body: "" });
  const [loading, setLoading] = useState(false);
  const load = useCallback(async () => {
    try {
      const data = await request<{ drivers: DriverAccount[] }>("/api/admin/drivers", {}, token);
      setDrivers(data.drivers);
    } catch (error) { setError(error instanceof Error ? error.message : "تعذر تحميل حسابات المندوبين."); }
  }, [token, setError]);
  useEffect(() => { void load(); }, [load]);
  const create = async (event: FormEvent) => {
    event.preventDefault(); setLoading(true);
    try {
      await request("/api/admin/drivers", { method: "POST", body: JSON.stringify(newDriver) }, token);
      setNewDriver({ name: "", email: "", phone: "", password: "" });
      setNotice("تم إنشاء حساب المندوب."); await load();
    } catch (error) { setError(error instanceof Error ? error.message : "تعذر إنشاء حساب المندوب."); }
    finally { setLoading(false); }
  };
  const beginEdit = (driver: DriverAccount) => {
    setEditing(driver.id);
    setEditForm({ name: driver.name, email: driver.email, phone: driver.phone || "", password: "", active: driver.active });
  };
  const save = async (driverId: string) => {
    try {
      const { password, ...details } = editForm;
      await request(`/api/admin/drivers/${driverId}`, { method: "PUT", body: JSON.stringify({ ...details, ...(password ? { password } : {}) }) }, token);
      setEditing(null); setNotice("تم تحديث حساب المندوب."); await load();
    } catch (error) { setError(error instanceof Error ? error.message : "تعذر تحديث الحساب."); }
  };
  const remove = async (driver: DriverAccount) => {
    if (!window.confirm(`حذف حساب المندوب ${driver.name}؟`)) return;
    try {
      await request(`/api/admin/drivers/${driver.id}`, { method: "DELETE" }, token);
      setNotice("تم حذف حساب المندوب."); await load();
    } catch (error) { setError(error instanceof Error ? error.message : "تعذر حذف حساب المندوب."); }
  };
  const send = async (recipientId: string) => {
    if (!notification.body.trim()) { setError("اكتب نص الإشعار أولاً."); return; }
    try {
      const data = await request<{ pushConfigured: boolean; pushSent: number }>("/api/admin/notifications", {
        method: "POST", body: JSON.stringify({ recipientType: "USER", recipientId, ...notification })
      }, token);
      setNotice(!data.pushConfigured ? "حُفظ الإشعار، لكن يلزم إعداد VAPID لإرساله والجهاز مغلق."
        : data.pushSent ? `تم إرسال الإشعار إلى ${data.pushSent} جهاز للمندوب.`
          : "حُفظ الإشعار، لكن المندوب لم يفعّل إشعارات هذا الجهاز بعد.");
    } catch (error) { setError(error instanceof Error ? error.message : "تعذر إرسال الإشعار."); }
  };
  return <div className="accounts-layout">
    <section className="card management-panel"><div className="section-heading"><span className="step-number pale"><Truck size={18} /></span><div><h2>حسابات المندوبين</h2><p className="muted">عرض وتعديل حالة الحساب وإرسال إشعار خاص.</p></div></div>
      {drivers.length ? drivers.map((driver) => <article className="account-row" key={driver.id}>
        {editing === driver.id ? <div className="account-edit">
          <label>الاسم<input value={editForm.name} onChange={(e) => setEditForm({ ...editForm, name: e.target.value })} /></label>
          <label>البريد<input type="email" dir="ltr" value={editForm.email} onChange={(e) => setEditForm({ ...editForm, email: e.target.value })} /></label>
          <label>الجوال<input inputMode="tel" value={editForm.phone} onChange={(e) => setEditForm({ ...editForm, phone: e.target.value })} /></label>
          <label className="account-active"><input type="checkbox" checked={editForm.active} onChange={(e) => setEditForm({ ...editForm, active: e.target.checked })} /> حساب نشط وقابل لتسجيل الدخول</label>
          <label>كلمة مرور جديدة <span className="optional">اختياري، 12 محرفاً على الأقل</span><input type="password" dir="ltr" minLength={12} value={editForm.password} onChange={(e) => setEditForm({ ...editForm, password: e.target.value })} /></label>
          <div className="account-actions"><button className="button primary" onClick={() => void save(driver.id)}><Check size={15} /> حفظ</button><button className="button quiet" onClick={() => setEditing(null)}>إلغاء</button></div>
        </div> : <div className="account-summary">
          <span className="avatar"><UserRound size={17} /></span><div><b>{driver.name}</b><small>{driver.email} · {driver.phone || "لا يوجد جوال"}</small></div>
          <span className={`availability ${driver.active ? "available" : ""}`}>{driver.active ? "نشط" : "متوقف"}</span>
          {canManage && <button className="icon-button" aria-label="تعديل" onClick={() => beginEdit(driver)}><Pencil size={15} /></button>}
          {canManage && <button className="icon-button danger-icon" aria-label="حذف" onClick={() => void remove(driver)}><Trash2 size={15} /></button>}
        </div>}
        {canManage && editing !== driver.id && <div className="account-notify"><input aria-label="عنوان الإشعار للمندوب" value={notification.title} onChange={(e) => setNotification({ ...notification, title: e.target.value })} placeholder="عنوان الإشعار" /><input aria-label="نص الإشعار للمندوب" value={notification.body} onChange={(e) => setNotification({ ...notification, body: e.target.value })} placeholder="اكتب رسالة خاصة للمندوب" /><button className="button secondary" onClick={() => void send(driver.id)}><Bell size={14} /> إرسال</button></div>}
      </article>) : <EmptyState title="لا يوجد مندوبون" body="أنشئ حساب أول مندوب من النموذج." />}
    </section>
    {canManage && <form className="card settings-card management-form" onSubmit={(event) => void create(event)}><h2>إضافة مندوب</h2>
      <label>الاسم<input required minLength={2} value={newDriver.name} onChange={(e) => setNewDriver({ ...newDriver, name: e.target.value })} /></label>
      <label>البريد الإلكتروني<input type="email" required dir="ltr" value={newDriver.email} onChange={(e) => setNewDriver({ ...newDriver, email: e.target.value })} /></label>
      <label>رقم الجوال<input inputMode="tel" value={newDriver.phone} onChange={(e) => setNewDriver({ ...newDriver, phone: e.target.value })} /></label>
      <label>كلمة المرور الأولية<input type="password" required minLength={12} maxLength={72} dir="ltr" value={newDriver.password} onChange={(e) => setNewDriver({ ...newDriver, password: e.target.value })} /></label>
      <button className="button primary" disabled={loading}><Plus size={16} /> إنشاء حساب المندوب</button>
    </form>}
  </div>;
}

function CustomersManagementPanel({ token, setError, setNotice }: {
  token: string;
  setError: (message: string) => void;
  setNotice: (message: string) => void;
}) {
  const [customers, setCustomers] = useState<CustomerAccount[]>([]);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(1);
  const [total, setTotal] = useState(0);
  const [newCustomer, setNewCustomer] = useState({ name: "", phone: "", address: "" });
  const [editing, setEditing] = useState<string | null>(null);
  const [editForm, setEditForm] = useState({ name: "", phone: "", address: "", latitude: "", longitude: "" });
  const [notification, setNotification] = useState({ title: "رسالة من المتجر", body: "" });
  const load = useCallback(async () => {
    try {
      const params = new URLSearchParams();
      if (search.trim()) params.set("q", search.trim());
      params.set("page", String(page));
      const data = await request<{ customers: CustomerAccount[]; total: number; pages: number }>(`/api/admin/customers?${params}`, {}, token);
      setCustomers(data.customers); setTotal(data.total); setPages(data.pages);
    } catch (error) { setError(error instanceof Error ? error.message : "تعذر تحميل حسابات العملاء."); }
  }, [search, page, token, setError]);
  useEffect(() => { setPage(1); }, [search]);
  useEffect(() => { const timer = window.setTimeout(() => void load(), 200); return () => window.clearTimeout(timer); }, [load]);
  const create = async (event: FormEvent) => {
    event.preventDefault();
    try {
      await request("/api/admin/customers", { method: "POST", body: JSON.stringify(newCustomer) }, token);
      setNewCustomer({ name: "", phone: "", address: "" });
      setNotice("تم إنشاء حساب العميل."); await load();
    } catch (error) { setError(error instanceof Error ? error.message : "تعذر إنشاء حساب العميل."); }
  };
  const beginEdit = (customer: CustomerAccount) => {
    setEditing(customer.id); setEditForm({
      name: customer.name, phone: customer.phone, address: customer.address,
      latitude: customer.latitude == null ? "" : String(customer.latitude),
      longitude: customer.longitude == null ? "" : String(customer.longitude)
    });
  };
  const save = async (customerId: string) => {
    try {
      const { latitude, longitude, ...details } = editForm;
      await request(`/api/admin/customers/${customerId}`, { method: "PUT", body: JSON.stringify({
        ...details,
        latitude: latitude.trim() ? Number(latitude) : null,
        longitude: longitude.trim() ? Number(longitude) : null
      }) }, token);
      setEditing(null); setNotice("تم تحديث حساب العميل."); await load();
    } catch (error) { setError(error instanceof Error ? error.message : "تعذر تحديث حساب العميل."); }
  };
  const remove = async (customer: CustomerAccount) => {
    if (!window.confirm(`حذف حساب ${customer.name}؟ ستبقى سجلات طلباته محفوظة.`)) return;
    try {
      await request(`/api/admin/customers/${customer.id}`, { method: "DELETE" }, token);
      setNotice("تم حذف حساب العميل مع الاحتفاظ بسجلات طلباته."); await load();
    } catch (error) { setError(error instanceof Error ? error.message : "تعذر حذف حساب العميل."); }
  };
  const send = async (recipientId: string) => {
    if (!notification.body.trim()) { setError("اكتب نص الإشعار أولاً."); return; }
    try {
      const data = await request<{ pushConfigured: boolean; pushSent: number }>("/api/admin/notifications", {
        method: "POST", body: JSON.stringify({ recipientType: "CUSTOMER", recipientId, ...notification })
      }, token);
      setNotice(!data.pushConfigured ? "حُفظ الإشعار، لكن يلزم إعداد VAPID لإرساله والجهاز مغلق."
        : data.pushSent ? `تم إرسال الإشعار إلى ${data.pushSent} جهاز للعميل.`
          : "حُفظ الإشعار، لكن العميل لم يفعّل إشعارات هذا الجهاز بعد.");
    } catch (error) { setError(error instanceof Error ? error.message : "تعذر إرسال الإشعار."); }
  };
  return <div className="accounts-layout">
    <section className="card management-panel"><div className="section-heading"><span className="step-number pale"><UserRound size={18} /></span><div><h2>حسابات العملاء</h2><p className="muted">عرض {customers.length.toLocaleString("ar")} من {total.toLocaleString("ar")}، تحفظ تلقائياً من الطلبات.</p></div></div>
      <label className="search-field"><Search size={16} /><input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="ابحث بالاسم أو رقم الجوال" /></label>
      {customers.length ? customers.map((customer) => <article className="account-row" key={customer.id}>
        {editing === customer.id ? <div className="account-edit">
          <label>الاسم<input value={editForm.name} onChange={(e) => setEditForm({ ...editForm, name: e.target.value })} /></label>
          <label>رقم الجوال<input inputMode="tel" value={editForm.phone} onChange={(e) => setEditForm({ ...editForm, phone: e.target.value })} /></label>
          <label>العنوان<input value={editForm.address} onChange={(e) => setEditForm({ ...editForm, address: e.target.value })} /></label>
          <label>خط العرض<input type="number" step="any" min="-90" max="90" value={editForm.latitude} onChange={(e) => setEditForm({ ...editForm, latitude: e.target.value })} /></label>
          <label>خط الطول<input type="number" step="any" min="-180" max="180" value={editForm.longitude} onChange={(e) => setEditForm({ ...editForm, longitude: e.target.value })} /></label>
          <div className="account-actions"><button className="button primary" onClick={() => void save(customer.id)}><Check size={15} /> حفظ</button><button className="button quiet" onClick={() => setEditing(null)}>إلغاء</button></div>
        </div> : <div className="account-summary">
          <span className="avatar"><UserRound size={17} /></span><div><b>{customer.name}</b><small>{customer.phone} · {customer.orderCount.toLocaleString("ar")} طلب · {customer.address || "لا يوجد عنوان"}</small></div>
          <button className="icon-button" aria-label="تعديل" onClick={() => beginEdit(customer)}><Pencil size={15} /></button>
          <button className="icon-button danger-icon" aria-label="حذف" onClick={() => void remove(customer)}><Trash2 size={15} /></button>
        </div>}
        {editing !== customer.id && <div className="account-notify"><input aria-label="عنوان الإشعار للعميل" value={notification.title} onChange={(e) => setNotification({ ...notification, title: e.target.value })} placeholder="عنوان الإشعار" /><input aria-label="نص الإشعار للعميل" value={notification.body} onChange={(e) => setNotification({ ...notification, body: e.target.value })} placeholder="اكتب رسالة خاصة لهذا العميل" /><button className="button secondary" onClick={() => void send(customer.id)}><Bell size={14} /> إرسال</button></div>}
      </article>) : <EmptyState title="لا يوجد عملاء مطابقون" body="تُنشأ حسابات العملاء تلقائياً مع أول طلب." />}
      <div className="history-pagination"><button className="button secondary" disabled={page <= 1} onClick={() => setPage((current) => current - 1)}>السابق</button><span>صفحة {page.toLocaleString("ar")} من {Math.max(pages, 1).toLocaleString("ar")}</span><button className="button secondary" disabled={page >= pages} onClick={() => setPage((current) => current + 1)}>التالي</button></div>
    </section>
    <form className="card settings-card management-form" onSubmit={(event) => void create(event)}><h2>إضافة حساب عميل</h2>
      <label>الاسم<input required minLength={2} value={newCustomer.name} onChange={(e) => setNewCustomer({ ...newCustomer, name: e.target.value })} /></label>
      <label>رقم الجوال<input required minLength={5} inputMode="tel" value={newCustomer.phone} onChange={(e) => setNewCustomer({ ...newCustomer, phone: e.target.value })} /></label>
      <label>العنوان<input value={newCustomer.address} onChange={(e) => setNewCustomer({ ...newCustomer, address: e.target.value })} /></label>
      <button className="button primary"><Plus size={16} /> إضافة العميل</button>
    </form>
  </div>;
}

function WebAppCard({ title, description, href, icon, tone }: {
  title: string;
  description: string;
  href: string;
  icon: ReactNode;
  tone: "customer" | "driver" | "admin";
}) {
  return <article className="card pwa-app-card">
    <span className={`pwa-app-icon ${tone}`}>{icon}</span>
    <div><h3>{title}</h3><p className="muted">{description}</p></div>
    <a className="button secondary" href={href} target="_blank" rel="noreferrer">فتح الواجهة <ArrowUpRight size={15} /></a>
  </article>;
}

function DriverPage({ session, setError, setNotice }: { session: StaffSession; setError: (message: string) => void; setNotice: (message: string) => void }) {
  const [orders, setOrders] = useState<Order[]>([]);
  const [collection, setCollection] = useState<Record<string, { method: "CASH" | "TRANSFER"; amount: string }>>({});
  const [refreshing, setRefreshing] = useState(false);
  const refresh = useCallback(async (manual = false) => {
    if (manual) setRefreshing(true);
    try { const result = await request<{ orders: Order[] }>("/api/orders", {}, session.token); setOrders(result.orders); }
    catch (e) { setError(e instanceof Error ? e.message : "تعذر تحديث الطلبات."); }
    finally { if (manual) setRefreshing(false); }
  }, [session.token, setError]);
  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void refresh(); }, 20_000);
    return () => window.clearInterval(timer);
  }, [refresh]);
  const markDelivered = async (order: Order) => {
    const data = collection[order.id] || { method: "CASH" as const, amount: String(order.total) };
    try {
      await request(`/api/orders/${order.id}/deliver`, { method: "POST", body: JSON.stringify({ collectionMethod: data.method, collectedAmount: Number(data.amount) }) }, session.token);
      setNotice("تم تأكيد التسليم والتحصيل."); await refresh(true);
    } catch (e) { setError(e instanceof Error ? e.message : "تعذر تأكيد التسليم."); }
  };
  const updateCollection = (id: string, field: "method" | "amount", value: string) => setCollection((current) => ({
    ...current, [id]: { method: current[id]?.method || "CASH", amount: current[id]?.amount || "", [field]: value }
  }));
  const assigned = orders.filter((order) => order.status === "OUT_FOR_DELIVERY");
  return <div className="driver-page"><div className="driver-welcome"><div className="driver-avatar"><Truck size={25} /></div><div><span className="eyebrow">يومك سعيد</span><h1>أهلاً، {session.user.name}</h1><p>طلباتك المسندة تظهر هنا، بالتوفيق!</p></div><NotificationsCenter sessionToken={session.token} setError={setError} setNotice={setNotice} /><button className="icon-button" onClick={() => void refresh(true)} aria-label="تحديث الطلبات"><RefreshCw size={18} className={refreshing ? "spin" : ""} /></button></div>
    <div className="driver-summary"><span><b>{assigned.length}</b><small>طلب قيد التوصيل</small></span><span><b>{orders.filter((o) => o.status === "DELIVERED").length}</b><small>تم تسليمه اليوم</small></span></div>
    {assigned.length === 0 ? <div className="card driver-empty"><span className="empty-icon"><PackageCheck size={30} /></span><h2>أنت على أتم الاستعداد</h2><p className="muted">ما فيه طلبات للتوصيل حالياً. بنحدث القائمة تلقائياً.</p><button className="button secondary" onClick={() => void refresh(true)}><RefreshCw size={15} /> تحديث الطلبات</button></div> :
      <div className="driver-orders">{assigned.map((order) => {
        const values = collection[order.id] || { method: "CASH" as const, amount: String(order.total) };
        return <article className="card driver-order-card" key={order.id}><div className="driver-order-head"><div><span className="status-pill pill-out_for_delivery">في الطريق</span><small>طلب #{order.id.slice(-6)}</small></div><time>{new Date(order.createdAt).toLocaleTimeString("ar", { hour: "2-digit", minute: "2-digit" })}</time></div>
          <h2>{order.customerName}</h2><a className="driver-phone" href={`tel:${order.customerPhone}`}><UserRound size={16} /> {order.customerPhone}</a>
          <div className="driver-address"><MapPin size={18} /><span>{order.address}</span></div>
          <a className="button map-button" href={mapLink(order)} target="_blank" rel="noreferrer"><MapPin size={16} /> افتح الموقع في الخرائط <ArrowUpRight size={14} /></a>
          <div className="driver-items"><b>محتويات الطلب</b><p>{order.items.length ? order.items.map((i) => `${i.name} (${i.quantity})`).join("، ") : order.rawText}</p><div className="driver-total"><span>المبلغ المطلوب</span><b>{money(order.total, "ر.س")}</b></div></div>
          {order.photos?.length ? <OrderPhotoGallery orderId={order.id} photos={order.photos} token={session.token} setError={setError} /> : null}
          <div className="collection-panel"><b>تأكيد التحصيل</b><div className="collection-controls"><select aria-label="طريقة الدفع" value={values.method} onChange={(e) => updateCollection(order.id, "method", e.target.value)}><option value="CASH">نقداً</option><option value="TRANSFER">تحويل بنكي</option></select><label><span>المبلغ المحصّل</span><input aria-label="المبلغ المحصل" type="number" min="0" step="0.01" value={values.amount} onChange={(e) => updateCollection(order.id, "amount", e.target.value)} /></label></div></div>
          <button className="button primary wide deliver-button" onClick={() => void markDelivered(order)}><CheckCircle2 size={19} /> تأكيد التسليم والتحصيل</button>
        </article>;
      })}</div>}
  </div>;
}

function StatCard({ icon, value, label, color }: { icon: ReactNode; value: number; label: string; color: string }) {
  return <div className="card stat-card"><span className={`stat-icon ${color}`}>{icon}</span><div><b>{value.toLocaleString("ar")}</b><small>{label}</small></div></div>;
}
function EmptyState({ title, body }: { title: string; body: string }) {
  return <div className="empty-state"><span className="empty-icon"><PackageCheck size={25} /></span><b>{title}</b><p>{body}</p></div>;
}

export default App;
