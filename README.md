# نظام إدارة طلبات البقالة

تطبيق عربي RTL لإدارة الطلبات النصية وتسعيرها ومتابعة توصيلها. مشروع monorepo يحتوي API بـ Express/TypeScript وPrisma/PostgreSQL، وواجهة React/Vite/Tailwind، وغلافي Capacitor لتطبيق Android للعميل والمندوب.

## الوظائف

- **العميل:** يرسل قائمته كنص حر وعنوان التوصيل وملاحظاته. يقسم التطبيق النص إلى أصناف للمعاينة، ويعرض التسعير ومسار الطلب للمتابعة برمز خاص. يمكنه قبول التسعير أو طلب تعديل أو إلغاء الطلب.
- **الإدارة/المستلم:** صندوق وارد، تنبيه عند السماح بإشعارات المتصفح، محرر تسعير ورسوم توصيل، إسناد الطلب للمندوب، وإدارة حسابات المندوبين وإعدادات العملة والمتجر.
- **المندوب:** قائمة الطلبات المسندة، اتصال بالعميل، رابط خرائط، وتأكيد التسليم مع المبلغ وطريقة التحصيل.
- **تطبيقات Android:** إطلاق بناء APK عبر GitHub Actions من لوحة المدير، أو تنزيل ملفات إعداد Capacitor بصيغة ZIP. ملف APK الناتج هو debug APK موقّع بمفتاح debug الخاص بالبناء، مناسب للتجربة والتوزيع الداخلي، وليس للنشر على Google Play.
- **التحديث اللحظي:** استقصاء دوري كل 20 ثانية أثناء ظهور الصفحة مع إيقاف/إبطاء العمل في الخلفية، وزر تحديث يدوي. لا يعتمد على اتصالات SSE طويلة قد تنقطع أثناء نوم خدمة Render المجانية.

## المتطلبات

- Node.js 22 أو أحدث وnpm.
- PostgreSQL 14 أو أحدث للتطوير المحلي.
- للنشر: حساب GitHub وحساب Render. GitHub Actions يبني APK عند تشغيله يدوياً أو عند طلبه من API بعد إعداد بيانات GitHub.

## إعداد التطوير المحلي

1. أنشئ قاعدة PostgreSQL باسم `grocery_orders` أو اختر قاعدة متاحة.
2. انسخ `.env.example` إلى `.env` من جذر المشروع (`Copy-Item .env.example .env` في PowerShell) وغيّر `DATABASE_URL` وكلمات مرور الحسابات التجريبية و`JWT_SECRET`. يجب أن تكون كلمات مرور البذر 12 محرفاً على الأقل وسر JWT 32 محرفاً على الأقل. لا ترفع `.env` إلى GitHub.
3. ثبّت Node.js 22+ ثم نفّذ في جذر المشروع:

   ```sh
   npm.cmd install
   npm.cmd run db:generate
   npm.cmd run db:migrate
   npm.cmd run db:seed
   npm.cmd run dev
   ```

4. افتح `http://localhost:5173`. تعمل API على `http://localhost:3000`، وتُمرّر Vite طلبات `/api` إلى API أثناء التطوير.
5. بيانات الحسابات المحلية التجريبية في `.env.example`: الإدارة `admin@example.com` / `ChangeMe-admin-123!`، والمندوب `driver@example.com` / `ChangeMe-driver-123!`. غيّر القيم فوراً ولا تستخدم كلمات المرور الافتراضية في بيئة مكشوفة.

لإنشاء migrations جديدة أثناء التطوير استخدم `npm.cmd run --workspace apps/api db:migrate:dev -- --name وصف_التغيير` ثم أضف migrations إلى Git. التشغيل الإنتاجي يستخدم `prisma migrate deploy` فقط ولا ينشئ migrations تلقائياً. البذر آمن لإعادة التشغيل ولا يعيد تعيين كلمات مرور مستخدم موجود.

## متغيرات البيئة

| المتغير | مطلوب | الوصف |
|---|---:|---|
| `DATABASE_URL` | نعم | رابط PostgreSQL مع `schema=public` عند التطوير. في Render يرتبط تلقائياً بقاعدة Blueprint. |
| `PORT` | لا | منفذ Express؛ يوفّره Render تلقائياً. الافتراضي محلياً `3000`. |
| `NODE_ENV` | لا | استخدم `production` للنشر؛ يفعّل خدمة `apps/web/dist` من Express. |
| `JWT_SECRET` | نعم | سر JWT عشوائي طويل (32 محرفاً على الأقل). ولّد قيمة جديدة، ولا تضعها في Git. |
| `JWT_EXPIRES_IN` | لا | صلاحية جلسة JWT؛ الافتراضي `12h`. |
| `SEED_ADMIN_EMAIL` | نعم للبذر | البريد الذي ينشئه seed لدخول الإدارة. |
| `SEED_ADMIN_PASSWORD` | نعم للبذر | كلمة مرور الإدارة، 12 محرفاً على الأقل. في Render يولّد Blueprint قيمة عشوائية. |
| `SEED_DRIVER_EMAIL` | نعم للبذر | البريد الذي ينشئه seed لدخول المندوب. |
| `SEED_DRIVER_PASSWORD` | نعم للبذر | كلمة مرور المندوب، 12 محرفاً على الأقل. عيّنها كـ secret في Render. |
| `GITHUB_TOKEN` | اختياري | Fine-grained Personal Access Token بصلاحية **Actions: Read and write** للمستودع. يُستخدم لإطلاق workflow وقراءة حالته. |
| `REPO_OWNER` | اختياري | اسم مستخدم/منظمة مالك مستودع GitHub. |
| `REPO_NAME` | اختياري | اسم مستودع GitHub المحتوي على workflow. |
| `GITHUB_WORKFLOW_FILE` | لا | اسم ملف workflow؛ الافتراضي `build-apks.yml`. |
| `GITHUB_DEFAULT_BRANCH` | لا | الفرع الذي يطلق عليه البناء؛ الافتراضي `main`. |
| `VITE_API_URL` | لا | بادئة API اختيارية عند الاستضافة المنفصلة. اتركها فارغة عند خدمة الواجهة من Express. |

## النشر على Render

1. ارفع المستودع إلى GitHub (الأوامر أدناه) وتأكد أن الفرع الافتراضي `main`.
2. في Render اختر **New + → Blueprint**, اربط المستودع، ووافق على إنشاء الموارد المعرفة في `render.yaml`.
3. ينشئ Blueprint خدمة Web مجانية وقاعدة PostgreSQL مجانية. يتم تنفيذ `npm ci --include=dev` ثم توليد Prisma وبناء الواجهة والخادم. عند بدء الخدمة تنفذ `prisma migrate deploy` ثم seed قبل تشغيل API، وتُخدم الواجهة من الخدمة نفسها.
4. أكمل `SEED_DRIVER_PASSWORD` في إعدادات Render بقيمة سرية بطول 12 محرفاً على الأقل. خزّن بيانات الدخول المولدة/المعينة بأمان قبل مشاركة رابط الخدمة.
5. افتح رابط Render وتحقق من `/api/health`. أول طلب بعد خمول الخطة المجانية قد يستغرق وقتاً حتى تستيقظ الخدمة. تتحدث الواجهات تلقائياً كل 20 ثانية وهي مرئية، وتدعم التحديث اليدوي.
6. للترقية، غيّر `plan` من `free` إلى الخطة المطلوبة في Blueprint/إعداد الخدمة، وارفع الخطة المناسبة لقاعدة البيانات بحسب احتياجك؛ لا يلزم تغيير التطبيق. تحقّق من حدود التخزين والنسخ الاحتياطي وسياسة الاحتفاظ الحالية لدى Render قبل اختيار خطة قاعدة البيانات.

## بناء APK من لوحة الإدارة

1. فعّل GitHub Actions للمستودع وتأكد من وجود `.github/workflows/build-apks.yml` في الفرع الافتراضي.
2. أنشئ Fine-grained PAT محدوداً لهذا المستودع وبصلاحيات **Actions: Read and write**. لا تستخدم رمزاً واسع الصلاحيات إن لم تكن تحتاجه.
3. أضف `GITHUB_TOKEN`, `REPO_OWNER`, و`REPO_NAME` كـ Environment Variables/Secrets لخدمة Render. `GITHUB_WORKFLOW_FILE` و`GITHUB_DEFAULT_BRANCH` اختياريان.
4. من لوحة المدير افتح **تصدير تطبيقات APK**، وحدد نوع التطبيق والاسم ومعرّف الحزمة ورابط HTTPS ولون السمة. واجهة API تتحقق من المدخلات وتطلب workflow dispatch عبر GitHub API.
5. تابع الحالة من اللوحة أو صفحة Actions في المستودع. عند اكتمال البناء يظهر زر لتنزيل ملف APK مباشرة في اللوحة، ويمكن أيضاً تنزيل Artifact باسم `customer-android-apk` أو `driver-android-apk` من GitHub Actions. الاحتفاظ الافتراضي للـ Artifact هو 30 يوماً.
6. زر ZIP ينزّل إعدادات Capacitor كحل احتياطي. ملف APK الناتج debug build للاختبار والتوزيع الداخلي؛ إعداد توقيع إصدار Play Store يحتاج keystore خاصاً وGitHub Secrets وخطوة release signing منفصلة.
7. لإطلاق البناء يدوياً من GitHub: **Actions → Build Android APK → Run workflow**، ثم أدخل `target` (`customer` أو `driver`)، و`app_name`، و`package_name`، و`start_url`، و`theme_color`.

## أوامر التحقق

بعد إعداد PostgreSQL و`.env`:

```sh
npm.cmd install
npm.cmd run db:generate
npm.cmd run db:migrate
npm.cmd run db:seed
npm.cmd run build
npm.cmd run start
```

اختبر صحة API بزيارة `http://localhost:3000/api/health`. للتطوير المتزامن استخدم `npm.cmd run dev`. لتشغيل workflow دون لوحة الإدارة افتح GitHub Actions وشغّله باستخدام مدخلات الاختبار المذكورة أعلاه.

## رفع المشروع إلى GitHub

من PowerShell في مجلد المشروع، بعد إنشاء مستودع فارغ على GitHub (من دون ملفات README تلقائية):

```powershell
git init
git add .
git commit -m "Build grocery order management app"
git branch -M main
git remote add origin https://github.com/OWNER/REPOSITORY.git
git push -u origin main
```

استبدل `OWNER` و`REPOSITORY` بمالك واسم المستودع الفعليين. لا تضف `.env` أو tokens أو ملفات keystore إلى المستودع.
