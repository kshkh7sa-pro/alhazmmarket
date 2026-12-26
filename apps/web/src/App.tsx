import { FormEvent, ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowDownLeft, ArrowLeft, ArrowUpRight, Bell, Check, CheckCircle2,
  Clock3, MapPin, Menu, PackageCheck, Plus, RefreshCw, Send, Settings2, ShoppingBasket, Smartphone,
  Truck, UserRound, X
} from "lucide-react";

const API = import.meta.env.VITE_API_URL || "";
type Role = "ADMIN" | "RECEIVER" | "DRIVER";
type OrderStatus = "SUBMITTED" | "PRICED_PENDING_APPROVAL" | "APPROVED_PREPARING" | "OUT_FOR_DELIVERY" | "DELIVERED" | "CANCELLED" | "REJECTED";
type Item = { id?: string; name: string; quantity: string; unitPrice: string | number; lineTotal: string | number };
type Order = {
  id: string; customerName: string; customerPhone: string; rawText: string; address: string; notes?: string | null;
  status: OrderStatus; items: Item[]; deliveryFee: string | number; total: string | number;
  quoteExpiresAt?: string | null; customerChangeNote?: string | null; createdAt: string; updatedAt: string;
  assignedDriver?: { id: string; name: string } | null; collectionMethod?: "CASH" | "TRANSFER" | null;
  collectedAmount?: string | number | null; events?: Array<{ status: OrderStatus; message?: string | null; createdAt: string }>;
};
type StaffSession = { token: string; user: { id: string; name: string; email: string; role: Role } };
type DraftItem = { name: string; quantity: string; unitPrice: string };
const statuses: Record<OrderStatus, string> = {
  SUBMITTED: "بانتظار التسعير", PRICED_PENDING_APPROVAL: "بانتظار موافقتك", APPROVED_PREPARING: "قيد التجهيز",
  OUT_FOR_DELIVERY: "في الطريق إليك", DELIVERED: "تم التوصيل", CANCELLED: "ملغي", REJECTED: "مرفوض"
};
const initialSettings = { storeName: "بقالة الحي", currency: "ر.س", deliveryFee: "10", quoteValidityHours: "24", logoUrl: "" };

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
function getStoredSession(): StaffSession | null {
  try { return JSON.parse(localStorage.getItem("staff-session") || "null") as StaffSession | null; } catch { return null; }
}
function playOrderAlert() {
  try {
    const audio = new AudioContext();
    const oscillator = audio.createOscillator();
    const gain = audio.createGain();
    oscillator.type = "sine";
    oscillator.frequency.value = 880;
    gain.gain.setValueAtTime(0.0001, audio.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.18, audio.currentTime + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + 0.35);
    oscillator.connect(gain);
    gain.connect(audio.destination);
    oscillator.start();
    oscillator.stop(audio.currentTime + 0.36);
    oscillator.onended = () => void audio.close();
  } catch (error) {
    console.error("Could not play new-order alert.", error);
  }
}

function App() {
  const [route, setRoute] = useState(window.location.pathname);
  const [session, setSession] = useState<StaffSession | null>(getStoredSession);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    const changeRoute = () => setRoute(window.location.pathname);
    window.addEventListener("popstate", changeRoute);
    return () => window.removeEventListener("popstate", changeRoute);
  }, []);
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
  const shellTitle = route.startsWith("/driver") ? "لوحة المندوب" : route.startsWith("/admin") ? "إدارة الطلبات" : "بقالة الحي";
  return (
    <div className="app-shell">
      <header className="topbar">
        <button className="brand" onClick={() => go("/")} aria-label="الصفحة الرئيسية">
          <span className="brand-mark"><ShoppingBasket size={22} /></span>
          <span><b>بقالة الحي</b><small>{shellTitle}</small></span>
        </button>
        <button className="menu-toggle icon-button" onClick={() => setMenuOpen((open) => !open)} aria-label="القائمة"><Menu size={21} /></button>
        <nav className={menuOpen ? "nav-links open" : "nav-links"}>
          <button onClick={() => go("/")}>اطلب الآن</button>
          <button onClick={() => go("/admin")}>الإدارة</button>
          <button onClick={() => go("/driver")}>المندوب</button>
          {session && <button className="nav-logout" onClick={logout}>تسجيل الخروج</button>}
        </nav>
      </header>
      <main className="page-wrap">
        {error && <div className="toast error-toast" role="alert"><X size={17} />{error}<button onClick={() => setError("")}>إغلاق</button></div>}
        {notice && <div className="toast success-toast" role="status"><Check size={17} />{notice}<button onClick={() => setNotice("")}>إغلاق</button></div>}
        {route.startsWith("/admin") ? (
          session && session.user.role !== "DRIVER"
            ? <AdminPage session={session} setError={setError} setNotice={setNotice} logout={logout} />
            : <LoginPage heading="دخول الإدارة" onLogin={login} setError={setError} />
        ) : route.startsWith("/driver") ? (
          session?.user.role === "DRIVER"
            ? <DriverPage session={session} setError={setError} setNotice={setNotice} />
            : <LoginPage heading="دخول المندوب" onLogin={login} setError={setError} />
        ) : <CustomerPage setError={setError} setNotice={setNotice} />}
      </main>
      <footer className="footer"><span>خدمة طلبات بقالة الحي</span><span>نخدمك بكل محبة <span aria-hidden="true">✦</span></span></footer>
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

function CustomerPage({ setError, setNotice }: { setError: (message: string) => void; setNotice: (message: string) => void }) {
  const [form, setForm] = useState({ customerName: "", customerPhone: "", rawText: "", address: "", notes: "" });
  const [tracking, setTracking] = useState<{ id: string; token: string } | null>(() => {
    try { return JSON.parse(localStorage.getItem("customer-order") || "null") as { id: string; token: string } | null; } catch { return null; }
  });
  const [order, setOrder] = useState<Order | null>(null);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [trackingError, setTrackingError] = useState("");
  const [storeSettings, setStoreSettings] = useState({ storeName: "بقالة الحي", currency: "ر.س", logoUrl: "" });
  const parsedItems = useMemo(() => form.rawText.split(/[\n،,]+/).map((s) => s.trim()).filter(Boolean), [form.rawText]);
  const quoteExpired = Boolean(order?.quoteExpiresAt && new Date(order.quoteExpiresAt).getTime() <= Date.now());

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
      const result = await request<{ order: Order; trackingToken: string }>("/api/orders", { method: "POST", body: JSON.stringify(form) });
      const next = { id: result.order.id, token: result.trackingToken };
      setTracking(next); localStorage.setItem("customer-order", JSON.stringify(next)); setOrder(result.order);
      setForm({ customerName: "", customerPhone: "", rawText: "", address: "", notes: "" });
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
      <div className="hero-art"><div className="sun-disc" />{storeSettings.logoUrl ? <img className="store-logo" src={storeSettings.logoUrl} alt={storeSettings.storeName} /> : <><span className="hero-emoji">🥬</span><span className="hero-emoji second">🍊</span></>}<span className="hero-sticker">طازج<br />كل يوم</span></div>
      <div className="hero-wave" />
    </section>
    <div className="customer-columns">
      <section className="card order-form-card">
        <div className="section-heading"><span className="step-number">١</span><div><h2>وش نجيب لك؟</h2><p className="muted">اكتب الأصناف والكميات في السطر، كل صنف بسطر.</p></div></div>
        <form onSubmit={(event) => void submit(event)}>
          <label>قائمة المشتريات<textarea required minLength={2} maxLength={5000} rows={5} value={form.rawText} onChange={(e) => setForm({ ...form, rawText: e.target.value })} placeholder={"مثال:\nحليب كامل الدسم ٢ لتر\nخبز بر ٢\nطماطم كيلو"} /></label>
          {parsedItems.length > 0 && <div className="parsed-chips">{parsedItems.slice(0, 6).map((item, i) => <span key={`${i}-${item}`}><Check size={12} />{item}</span>)}{parsedItems.length > 6 && <span>+{parsedItems.length - 6}</span>}</div>}
          <div className="form-grid">
            <label>الاسم<input required maxLength={100} value={form.customerName} onChange={(e) => setForm({ ...form, customerName: e.target.value })} placeholder="الاسم الكريم" /></label>
            <label>رقم الجوال<input required maxLength={40} value={form.customerPhone} onChange={(e) => setForm({ ...form, customerPhone: e.target.value })} placeholder="05xxxxxxxx" inputMode="tel" /></label>
          </div>
          <label>عنوان التوصيل<input required minLength={5} maxLength={500} value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} placeholder="الحي، الشارع، رقم المبنى" /></label>
          <label>ملاحظات إضافية <span className="optional">اختياري</span><textarea rows={2} maxLength={1000} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} placeholder="مثال: يفضل الموز الأخضر" /></label>
          <button className="button primary wide" disabled={busy || !form.rawText.trim()}>{busy ? "جارٍ إرسال الطلب…" : "أرسل الطلب"}<Send size={17} /></button>
        </form>
      </section>
      <section className="card track-card">
        <div className="track-header"><div className="section-heading"><span className="step-number pale">٢</span><div><h2>تابع طلبك</h2><p className="muted">تحديث تلقائي مع إمكانية التحديث اليدوي.</p></div></div>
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
              {order.status === "PRICED_PENDING_APPROVAL" && <>
                <div className="quote-table">
                          <div className="quote-label"><b>تفاصيل التسعير</b><small>{quoteExpired ? "انتهت صلاحية هذا التسعير" : `صالح حتى ${order.quoteExpiresAt ? new Date(order.quoteExpiresAt).toLocaleString("ar") : "—"}`}</small></div>
                          {order.items.map((item, i) => <div className="quote-row" key={item.id || i}><span>{item.name}<small>{item.quantity} × {money(item.unitPrice, storeSettings.currency)}</small></span><b>{money(item.lineTotal, storeSettings.currency)}</b></div>)}
                          <div className="quote-row delivery-row"><span>رسوم التوصيل</span><b>{money(order.deliveryFee, storeSettings.currency)}</b></div>
                          <div className="quote-total"><span>الإجمالي</span><b>{money(order.total, storeSettings.currency)}</b></div>
                </div>
                <div className="customer-actions"><button className="button primary" disabled={quoteExpired} onClick={() => void customerAction("approve")}><Check size={16} /> أوافق وابدأ التجهيز</button>
                          <button className="button secondary" disabled={quoteExpired} onClick={() => { const note = window.prompt("اكتب ما تريد تعديله:"); if (note?.trim()) { void request<{ order: Order }>(`/api/orders/${tracking.id}/customer-action`, { method: "POST", headers: { "X-Tracking-Token": tracking.token }, body: JSON.stringify({ action: "change", note }) }).then((data) => { setOrder(data.order); setNotice("وصل طلب التعديل إلى المستلم."); }).catch((e: unknown) => setError(e instanceof Error ? e.message : "تعذر إرسال التعديل.")); } }}><ArrowUpRight size={16} /> أطلب تعديل</button>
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
  </div>;
}

function AdminPage({ session, setError, setNotice, logout }: { session: StaffSession; setError: (message: string) => void; setNotice: (message: string) => void; logout: () => void }) {
  const [orders, setOrders] = useState<Order[]>([]);
  const [drivers, setDrivers] = useState<Array<{ id: string; name: string; email: string; active: boolean }>>([]);
  const [settings, setSettings] = useState(initialSettings);
  const [selected, setSelected] = useState<string>("");
  const [drafts, setDrafts] = useState<DraftItem[]>([]);
  const [fee, setFee] = useState("10");
  const [tab, setTab] = useState<"orders" | "drivers" | "settings" | "apk">("orders");
  const [loading, setLoading] = useState(false);
  const [soundEnabled, setSoundEnabled] = useState(() => localStorage.getItem("order-alert-sound") === "on");
  const [apk, setApk] = useState({ target: "customer", app_name: "بقالة الحي", package_name: "com.example.grocery.customer", start_url: window.location.origin, theme_color: "#167c61" });
  const [runs, setRuns] = useState<Array<{ id: number; status: string; conclusion: string | null; url: string; artifactName: string | null; artifactDownloadUrl: string | null; createdAt: string }>>([]);
  const [driverForm, setDriverForm] = useState({ name: "", email: "", password: "" });
  const [creating, setCreating] = useState(false);

  const refresh = useCallback(async (manual = false) => {
    if (manual) setLoading(true);
    try {
      const [orderData, driverData, settingData] = await Promise.all([
        request<{ orders: Order[] }>("/api/orders", {}, session.token),
        request<{ drivers: typeof drivers }>("/api/admin/drivers", {}, session.token),
        request<{ settings: Record<string, string> }>("/api/admin/settings", {}, session.token)
      ]);
      setOrders(orderData.orders); setDrivers(driverData.drivers);
      setSettings({ ...initialSettings, ...settingData.settings });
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
      if ("Notification" in window && Notification.permission === "granted") {
        new Notification("طلب بقالة جديد", { body: `لديك ${pendingCount} طلبات بانتظار التسعير.` });
      }
      if (soundEnabled) playOrderAlert();
    }
    sessionStorage.setItem("pending-count", String(pendingCount));
  }, [pendingCount, soundEnabled]);
  const toggleAlerts = async () => {
    if ("Notification" in window && Notification.permission === "default") await Notification.requestPermission();
    const enabled = !soundEnabled;
    localStorage.setItem("order-alert-sound", enabled ? "on" : "off");
    setSoundEnabled(enabled);
    if (enabled) playOrderAlert();
  };
  function selectOrder(order: Order) {
    setSelected(order.id);
    setDrafts(order.items.length ? order.items.map((item) => ({ name: item.name, quantity: item.quantity, unitPrice: String(item.unitPrice) })) :
      order.rawText.split(/[\n،,]+/).map((name) => name.trim()).filter(Boolean).map((name) => ({ name, quantity: "1", unitPrice: "" })));
    setFee(String(order.deliveryFee || settings.deliveryFee));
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
  const saveSettings = async (event: FormEvent) => {
    event.preventDefault();
    try {
      await request("/api/admin/settings", { method: "PUT", body: JSON.stringify(settings) }, session.token);
      setNotice("تم حفظ الإعدادات.");
    } catch (e) { setError(e instanceof Error ? e.message : "تعذر حفظ الإعدادات."); }
  };
  const createDriver = async (event: FormEvent) => {
    event.preventDefault(); setCreating(true);
    try {
      await request("/api/admin/drivers", { method: "POST", body: JSON.stringify(driverForm) }, session.token);
      setDriverForm({ name: "", email: "", password: "" }); setNotice("تمت إضافة المندوب."); await refresh(true);
    } catch (e) { setError(e instanceof Error ? e.message : "تعذرت إضافة المندوب."); } finally { setCreating(false); }
  };
  const buildApk = async (event: FormEvent) => {
    event.preventDefault();
    try {
      const result = await request<{ workflowUrl: string }>("/api/admin/apk/build", { method: "POST", body: JSON.stringify(apk) }, session.token);
      setNotice("بدأ بناء APK على GitHub Actions."); window.open(result.workflowUrl, "_blank", "noopener,noreferrer"); await loadRuns();
    } catch (e) { setError(e instanceof Error ? e.message : "تعذر بدء بناء APK."); }
  };
  const loadRuns = async () => {
    try { const data = await request<{ runs: typeof runs }>("/api/admin/apk/status", {}, session.token); setRuns(data.runs); }
    catch (e) { setError(e instanceof Error ? e.message : "تعذر جلب حالة البناء."); }
  };
  const downloadArtifact = async (run: typeof runs[number]) => {
    if (!run.artifactDownloadUrl || !run.artifactName) return;
    try {
      const response = await fetch(`${API}${run.artifactDownloadUrl}`, { headers: { Authorization: `Bearer ${session.token}` } });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || "تعذر تنزيل ملف APK.");
      }
      const objectUrl = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = objectUrl;
      link.download = `${run.artifactName.replace("-android-apk", "")}.apk`;
      link.click();
      URL.revokeObjectURL(objectUrl);
    } catch (e) { setError(e instanceof Error ? e.message : "تعذر تنزيل ملف APK."); }
  };
  const downloadBundle = async () => {
    try {
      const response = await fetch(`${API}/api/admin/apk/config.zip`, { headers: { Authorization: `Bearer ${session.token}` } });
      if (!response.ok) throw new Error("تعذر تنزيل حزمة الإعداد.");
      const link = document.createElement("a"); link.href = URL.createObjectURL(await response.blob());
      link.download = "mobile-wrappers-config.zip"; link.click(); URL.revokeObjectURL(link.href);
    } catch (e) { setError(e instanceof Error ? e.message : "تعذر التنزيل."); }
  };
  const updateDriverForm = (key: keyof typeof driverForm, value: string) => setDriverForm((form) => ({ ...form, [key]: value }));

  return <div className="admin-page">
    <div className="page-title-row"><div><span className="eyebrow">مساحة العمل</span><h1>صباح الخير، {session.user.name}</h1><p className="muted">إدارة الطلبات والتوصيل من مكان واحد.</p></div>
      <div className="title-actions"><button className="button secondary" onClick={() => void refresh(true)}><RefreshCw size={16} className={loading ? "spin" : ""} /> تحديث</button><button className="button quiet" onClick={logout}>خروج</button></div></div>
    <div className="stats-row"><StatCard icon={<ShoppingBasket />} value={orders.length} label="إجمالي الطلبات" color="green" /><StatCard icon={<Bell />} value={pendingCount} label="بانتظار التسعير" color="orange" /><StatCard icon={<Truck />} value={orders.filter((o) => o.status === "OUT_FOR_DELIVERY").length} label="في التوصيل" color="blue" /><StatCard icon={<CheckCircle2 />} value={orders.filter((o) => o.status === "DELIVERED").length} label="تم تسليمها" color="purple" /></div>
    <div className="admin-tabs" role="tablist">
      {[["orders", "الطلبات", <ShoppingBasket size={16} />], ["drivers", "المناديب", <Truck size={16} />], ["settings", "الإعدادات", <Settings2 size={16} />], ["apk", "تصدير تطبيقات APK", <Smartphone size={16} />]].map(([key, title, icon]) =>
        <button key={key as string} className={tab === key ? "active" : ""} onClick={() => { setTab(key as typeof tab); if (key === "apk") void loadRuns(); }}>{icon}{title}</button>)}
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
          <div className="detail-info"><div><MapPin size={16} /><span><b>العنوان</b><small>{activeOrder.address}</small></span><a target="_blank" rel="noreferrer" href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(activeOrder.address)}`}>الخريطة <ArrowUpRight size={13} /></a></div>
            <div><ShoppingBasket size={16} /><span><b>الطلب النصي</b><small>{activeOrder.rawText}</small></span></div>
            {activeOrder.notes && <div><Menu size={16} /><span><b>ملاحظات</b><small>{activeOrder.notes}</small></span></div>}
            {activeOrder.customerChangeNote && <div className="change-note"><ArrowDownLeft size={15} /><span><b>طلب تعديل العميل</b><small>{activeOrder.customerChangeNote}</small></span></div>}
          </div>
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
          {activeOrder.status === "APPROVED_PREPARING" && <div className="assign-panel"><div><h3>جاهز للتوصيل</h3><p className="muted">عيّن مندوباً لإرسال الطلب للتوصيل.</p></div><label>اختيار المندوب<select value={activeOrder.assignedDriver?.id || ""} onChange={(e) => void assignDriver(e.target.value)}><option value="">اختر مندوباً…</option>{drivers.filter((d) => d.active).map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}</select></label></div>}
          {["OUT_FOR_DELIVERY", "DELIVERED"].includes(activeOrder.status) && <div className="delivery-summary"><Truck size={18} /><div><b>{activeOrder.assignedDriver?.name || "المندوب"}</b><small>{activeOrder.status === "DELIVERED" ? `تم التحصيل: ${money(activeOrder.collectedAmount || 0, settings.currency)} (${activeOrder.collectionMethod === "CASH" ? "نقداً" : "تحويل"})` : "الطلب خرج للتوصيل"}</small></div></div>}
        </>}
      </section>
    </div>}
    {tab === "drivers" && <div className="settings-layout">
      <section className="card settings-card"><div className="section-heading"><span className="step-number pale"><Truck size={18} /></span><div><h2>فريق التوصيل</h2><p className="muted">إدارة حسابات المندوبين.</p></div></div>
        {drivers.length ? drivers.map((driver) => <div className="driver-row" key={driver.id}><span className="avatar"><UserRound size={17} /></span><div><b>{driver.name}</b><small>{driver.email}</small></div><span className={`availability ${driver.active ? "available" : ""}`}>{driver.active ? "نشط" : "متوقف"}</span></div>) : <EmptyState title="لا يوجد مندوبون" body="أضف أول مندوب من النموذج." />}
      </section>
      <form className="card settings-card" onSubmit={(e) => void createDriver(e)}><h2>إضافة مندوب</h2><p className="muted">أنشئ بيانات دخول آمنة للمندوب.</p>
        <label>الاسم<input required minLength={2} value={driverForm.name} onChange={(e) => updateDriverForm("name", e.target.value)} /></label>
        <label>البريد الإلكتروني<input type="email" required value={driverForm.email} onChange={(e) => updateDriverForm("email", e.target.value)} dir="ltr" /></label>
        <label>كلمة المرور المؤقتة<input type="password" required minLength={12} maxLength={72} value={driverForm.password} onChange={(e) => updateDriverForm("password", e.target.value)} dir="ltr" /></label>
        <button className="button primary" disabled={creating}><Plus size={16} /> إضافة المندوب</button>
      </form>
    </div>}
    {tab === "settings" && <form className="card settings-form" onSubmit={(e) => void saveSettings(e)}><div className="section-heading"><span className="step-number pale"><Settings2 size={18} /></span><div><h2>إعدادات المتجر</h2><p className="muted">خصص تفاصيل متجرك وطريقة التسعير.</p></div></div>
      <div className="settings-fields"><label>اسم المتجر<input required value={settings.storeName} onChange={(e) => setSettings({ ...settings, storeName: e.target.value })} /></label>
        <label>العملة<input required maxLength={12} value={settings.currency} onChange={(e) => setSettings({ ...settings, currency: e.target.value })} /></label>
        <label>رسوم التوصيل الافتراضية<input type="number" min="0" step="0.01" value={settings.deliveryFee} onChange={(e) => setSettings({ ...settings, deliveryFee: e.target.value })} /></label>
        <label>صلاحية التسعير (ساعة)<input type="number" min="1" max="168" value={settings.quoteValidityHours} onChange={(e) => setSettings({ ...settings, quoteValidityHours: e.target.value })} /></label>
        <label className="full-width">رابط الشعار أو صورة Base64 صغيرة<input value={settings.logoUrl} onChange={(e) => setSettings({ ...settings, logoUrl: e.target.value })} placeholder="https://example.com/logo.png" dir="ltr" /></label></div>
      <button className="button primary"><Check size={16} /> حفظ الإعدادات</button>
    </form>}
    {tab === "apk" && <div className="apk-layout"><section className="card apk-intro"><span className="apk-icon"><Smartphone size={25} /></span><span className="eyebrow">تطبيقك.. على جوالك</span><h2>تصدير تطبيقات APK</h2><p className="muted">ابنِ نسخة أندرويد خفيفة لعميلك أو لفريق التوصيل. يتم البناء على GitHub Actions دون تحميل بيئة Android على الخادم.</p>
      <div className="apk-steps"><span><b>١</b> أدخل إعدادات التطبيق</span><span><b>٢</b> ابدأ البناء على GitHub</span><span><b>٣</b> نزّل APK من ملف البناء</span></div>
      <button className="button secondary wide" onClick={() => void downloadBundle()}><ArrowDownLeft size={16} /> تنزيل حزمة الإعداد ZIP</button>
      <small className="muted">تحتاج إلى إعداد GITHUB_TOKEN وREPO_OWNER وREPO_NAME في متغيرات البيئة.</small>
    </section><div className="apk-right"><form className="card apk-form" onSubmit={(e) => void buildApk(e)}><h3>إعداد البناء</h3>
      <label>نوع التطبيق<select value={apk.target} onChange={(e) => setApk({ ...apk, target: e.target.value, app_name: e.target.value === "customer" ? "بقالة الحي" : "مندوب بقالة الحي", package_name: e.target.value === "customer" ? "com.example.grocery.customer" : "com.example.grocery.driver" })}><option value="customer">تطبيق العميل</option><option value="driver">تطبيق المندوب</option></select></label>
      <label>اسم التطبيق<input required maxLength={40} value={apk.app_name} onChange={(e) => setApk({ ...apk, app_name: e.target.value })} /></label>
      <label>معرّف الحزمة<input required pattern="[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*){1,5}" value={apk.package_name} onChange={(e) => setApk({ ...apk, package_name: e.target.value })} dir="ltr" /></label>
      <label>رابط البداية (HTTPS)<input required type="url" pattern="https://.*" value={apk.start_url} onChange={(e) => setApk({ ...apk, start_url: e.target.value })} dir="ltr" /></label>
      <label>لون التطبيق<input required type="color" value={apk.theme_color} onChange={(e) => setApk({ ...apk, theme_color: e.target.value })} /></label>
      <button className="button primary wide"><Smartphone size={16} /> بدء بناء APK</button></form>
      <section className="card builds-card"><div className="card-head"><div><h3>حالة البناء</h3><small>آخر تشغيلات GitHub Actions</small></div><button className="icon-button" onClick={() => void loadRuns()} aria-label="تحديث حالة البناء"><RefreshCw size={16} /></button></div>
        {runs.length === 0 ? <p className="muted empty-build">لا توجد عمليات بناء حديثة.</p> : runs.map((run) => <div className="build-row" key={run.id}><span className={`build-dot ${run.conclusion === "success" ? "build-ok" : run.status === "in_progress" ? "build-running" : ""}`} />
          <div><b>#{run.id} · {run.conclusion || run.status}</b><small>{new Date(run.createdAt).toLocaleString("ar")}</small></div>
          {run.artifactDownloadUrl && <button className="artifact-download" onClick={() => void downloadArtifact(run)}><ArrowDownLeft size={13} /> تنزيل APK</button>}
          <a href={run.url} target="_blank" rel="noreferrer">التفاصيل <ArrowUpRight size={13} /></a></div>)}
        <small className="muted build-hint">يحوّل الخادم GitHub Artifact إلى ملف APK مباشر للتنزيل.</small>
      </section></div></div>}
  </div>;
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
  return <div className="driver-page"><div className="driver-welcome"><div className="driver-avatar"><Truck size={25} /></div><div><span className="eyebrow">يومك سعيد</span><h1>أهلاً، {session.user.name}</h1><p>طلباتك المسندة تظهر هنا، بالتوفيق!</p></div><button className="icon-button" onClick={() => void refresh(true)} aria-label="تحديث الطلبات"><RefreshCw size={18} className={refreshing ? "spin" : ""} /></button></div>
    <div className="driver-summary"><span><b>{assigned.length}</b><small>طلب قيد التوصيل</small></span><span><b>{orders.filter((o) => o.status === "DELIVERED").length}</b><small>تم تسليمه اليوم</small></span></div>
    {assigned.length === 0 ? <div className="card driver-empty"><span className="empty-icon"><PackageCheck size={30} /></span><h2>أنت على أتم الاستعداد</h2><p className="muted">ما فيه طلبات للتوصيل حالياً. بنحدث القائمة تلقائياً.</p><button className="button secondary" onClick={() => void refresh(true)}><RefreshCw size={15} /> تحديث الطلبات</button></div> :
      <div className="driver-orders">{assigned.map((order) => {
        const values = collection[order.id] || { method: "CASH" as const, amount: String(order.total) };
        return <article className="card driver-order-card" key={order.id}><div className="driver-order-head"><div><span className="status-pill pill-out_for_delivery">في الطريق</span><small>طلب #{order.id.slice(-6)}</small></div><time>{new Date(order.createdAt).toLocaleTimeString("ar", { hour: "2-digit", minute: "2-digit" })}</time></div>
          <h2>{order.customerName}</h2><a className="driver-phone" href={`tel:${order.customerPhone}`}><UserRound size={16} /> {order.customerPhone}</a>
          <div className="driver-address"><MapPin size={18} /><span>{order.address}</span></div>
          <a className="button map-button" href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(order.address)}`} target="_blank" rel="noreferrer"><MapPin size={16} /> افتح الموقع في الخرائط <ArrowUpRight size={14} /></a>
          <div className="driver-items"><b>محتويات الطلب</b><p>{order.items.length ? order.items.map((i) => `${i.name} (${i.quantity})`).join("، ") : order.rawText}</p><div className="driver-total"><span>المبلغ المطلوب</span><b>{money(order.total, "ر.س")}</b></div></div>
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
