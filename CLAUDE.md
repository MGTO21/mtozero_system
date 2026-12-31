# Mtozero Shop — نظام إدارة المخزون والمبيعات

سياق دائم للمشروع. اقرأ هذا الملف قبل أي تعديل.

## ما هو المشروع

نظام سحابي حقيقي **قيد الاستخدام اليومي** لمتجر أحذية وملابس (Mtozero Shop) في الأبيض، ولاية
شمال كردفان، السودان. المالك يبيع عبر واتساب وفيسبوك ومن المحل. النظام يحل محل التفتيش اليدوي
في الكراتين لمعرفة توفر المقاسات، ويتابع المبيعات والأرباح والديون من أي جهاز.

**ليس نموذجاً تجريبياً.** أي تعديل يجب أن يكون بجودة إنتاج: لا بيانات وهمية، لا شاشات نصف
مكتملة، ولا عمليات تكتب بيانات ناقصة.

## Stack

| الطبقة | التقنية |
|---|---|
| Frontend | Next.js 14 (App Router) + TypeScript (strict) |
| Styling | Tailwind CSS (dark mode بـ class) |
| Backend | Firebase — Firestore + Auth (بريد/كلمة مرور). **بدون Cloud Storage** |
| الصور | مصغّرة مضغوطة داخل مستند المنتج + نسخة كاملة اختيارية على Cloudinary |
| Offline | Firestore persistent cache (IndexedDB) + service worker لقشرة التطبيق |
| Deploy | Vercel |

اللغة: **واجهة المستخدم عربية RTL بالكامل. الكود والتعليقات بالإنجليزية.**

## بنية المشروع

```
src/
  app/
    layout.tsx            الخطوط + المزوّدات + تفعيل الثيم قبل أول رسم
    page.tsx              يحوّل إلى /dashboard
    login/                شاشة الدخول
    offline/              الصفحة التي يعرضها الـ service worker بدون شبكة
    (app)/                كل الشاشات المحمية خلف AppShell
      dashboard/ sell/ sales/ close/ customers/ debts/
      inventory/ shipments/ expenses/ reports/ activity/ team/ settings/
  components/
    layout/               AppShell (الشريط الجانبي + الشريط السفلي) + nav
    providers/            Auth / Theme / Toast
    ui/                   Button, Sheet, Feedback, Confirm, DateRange, PageHeader, Icons
    inventory/ sell/ sales/ dashboard/ pwa/
  lib/
    firebase.ts           تهيئة SDK + الكاش الدائم + التطبيق الثانوي لإنشاء الموظفين
    types.ts              نموذج البيانات كاملاً + التسميات العربية
    db/                   طبقة الوصول للبيانات (products, sales, expenses, users, activity)
    analytics.ts          كل التجميعات (ملخصات، أفضل المنتجات، الراكد، المدينون)
    format.ts             المال، الأرقام، التواريخ، أرقام واتساب
    db/sale-math.ts       حساب الدفعات والمبالغ (نقي، بلا Firestore) — يُعاد تصديره من sales/products
    offline/              الطابور المحلي: outbox (التخزين)، operations (submit*/sync)، overlay (العرض)، write (settle)
    invoice.ts            InvoiceModel واحد → نص واتساب + صورة + طباعة، ورسالة تذكير الدين
    csv.ts                تصدير CSV/JSON بترميز يقرأه Excel عربياً
  app/invoice/            صفحة الطباعة `/invoice?id=` (static عمداً لتفتح بدون شبكة)
  app/(app)/sync/         مراجعة العمليات المعلّقة والمرفوضة
  app/(app)/offers/       الكوبونات والعروض وقسائم الهدايا (المالك)
  app/card/               بطاقة العميل العامة `/card?p=` — رصيده وكوده والعروض، بدون تسجيل دخول
  lib/db/promos.ts        الكوبونات، البطاقات، وهدايا الرصيد
  app/(store)/            المتجر الإلكتروني العام على `/`: الرئيسية، /shop، /p/[id]، /cart، /order
                          صفحات سيرفر تقرأ Firestore REST (lib/store/server.ts) — للسرعة ومعاينة الروابط
  app/img/[id]            صورة المنتج كرابط حقيقي من الـthumb المخزّن (للشبكة ومعاينة واتساب)
  app/(app)/orders/       طلبات الموقع: جديد ← مؤكَّد ← في الطريق ← اتسلّم (يتحوّل لبيعة عبر submitSale)
  lib/db/store.ts         الكتالوج العام + ناشره، إعدادات المتجر، والطلبات
  lib/store/model.ts      تحويل نقي (بلا Firestore) لمستند الكتالوج وإعدادات الواجهة — يستعمله السيرفر والتطبيق
  lib/store/prefs.ts      ما يتذكّره متصفح الزائر: المفضلة، شوهد مؤخراً، «مقاسي»، الشكل، ولوحة السلة/البحث
  app/(app)/storefront/   «واجهة المتجر» (المالك): الشكل، البانرات، ترتيب الأقسام، الشريط المتحرك، السوشيال، التوصيل
  app/banner/[id]         صورة البانر كرابط حقيقي من storefront/banner_{id}
  app/(store)/store.css   شكلا المتجر: `light` (فاتح جريء) و`luxe` (ليلي فاخر) — نفس متغيرات الأدوار على `#store-root`
  app/(app)/waiting/      «منتظرين التوفير»: طلبات «نبّهني» من الموقع مجمّعة بالمقاس + زرار واتساب لما يرجع
  lib/db/restock.ts       restockRequests (إنشاء عام بشكل صارم، قراءة للموظفين) + التجميع ونص الرسالة
  lib/product-poster.ts   بوستر المنتج للسوشيال (4:5 و9:16) — مقاسات متوفرة فقط، بلا تكلفة أو كميات
  lib/hooks/useOrderAlert.ts  صوت + اهتزاز + إشعار + عدّاد في العنوان عند طلب جديد (يرنّ للزيادة فقط)
  lib/db/categories.ts    التصنيفات الديناميكية في storefront/categories (المالك يديرها من المخزون ← «التصنيفات»).
                          `Category` نص حر؛ «shoes» و«clothing» ثابتان دائماً. الاسم عبر `categoryName`/`categoryById`
                          لا `CATEGORY_LABEL`، والمقاسات الجاهزة ودليل المقاسات حسب `sizeKind` (shoes/clothing/none).
  lib/store/seo.ts        JSON-LD (متجر، موقع+بحث، منتج+عرض، مسار، قائمة) — حقائق عامة فقط
  lib/store/site.ts       `siteUrl()` و`PRIVATE_PATHS` (شاشات الموظفين: noindex + Disallow)
  app/robots.ts sitemap.ts llms.txt/  محركات البحث ومساعدات الذكاء الاصطناعي. الـroot layout افتراضه noindex،
                          و(store) يفتحه — أي صفحة موظفين جديدة تُضاف لـ`PRIVATE_PATHS`.

> **الموقع ديناميكي بالكامل من `storefront/config`**: الأقسام (`sections`) مرتّبة ومفعّلة من لوحة الإدارة،
> والبانرات صورها في مستندات `storefront/banner_{id}` منفصلة (لا داخل config). أي حقل جديد في الإعدادات
> يمر على `mapStoreConfig` في `lib/store/model.ts` بقيمة افتراضية — والقسم الجديد يُضاف لـ`DEFAULT_SECTIONS`
> فيظهر تلقائياً بدون إعادة حفظ. عروض المنتج (`compareAtPrice`، `featured`، `storeBadge`) تُكتب من شاشة المنتج
> وتمر على `toCatalog`. **الصور الإضافية** (`gallery`) لا تُخزَّن في مستند المنتج — كل صورة مستند
> `catalogThumbs/{productId}_g{id}` والمنتج يحمل id وhash فقط، لأن `products` محمّل كاملاً على كل جهاز.
> وبنفس المنطق: `thumbData` يظل صغيراً (360px) للتطبيق، ونسخة واضحة (1100px) للموقع في
> `catalogThumbs/{productId}_hd` مع `hdHash` في المنتج. اعرضها عبر `productHdPath` / `productSrcSet`.
>
> **لوغو واحد في كل مكان**: اللوغو المرفوع في الإعدادات (للفاتورة) له نسخة عامة في `storefront/logo` ينشرها
> جهاز المالك (`useLogoPublisher` في AppShell). منها تُولَّد أيقونة التبويب والتطبيق (`/brand/icon/[size]`)،
> صورة معاينة الروابط (`/brand/og`)، `/favicon.ico` و`/manifest.json`. `Brand` يأخذ `src`، و`LiveBrand`
> للشاشات خارج التطبيق. مسارات الصور على **edge** (نسخة Node من ImageResponse تتعطّل على Windows). شكل المتجر لا يتأثر بثيم الموظف: `.store` تعيد تعريف كل المتغيرات.
>
> **المتجر لا يحمّل Firebase SDK أبداً** (قسّم حجمه للنص): `AuthProvider` في `StaffAuth` داخل layouts
> الموظفين/الدخول/الفاتورة فقط لا في الـroot، والطلب و«نبّهني» يمرّان بالسيرفر (`/api/orders`، `/api/restock`،
> كود المتصفح في `lib/store/order-client.ts` بلا Firebase، والتحقق المشترك في `order-model.ts`). أي import من
> `lib/db/*` أو `firebase/*` (غير `import type`) داخل `components/store` أو `lib/format` يرجّع ~115KB لكل زائر —
> افحص بـ `next build` (الرئيسية ≈109KB). `/img` يرجّع WebP لمن يقبله و`?w=640` للشبكة، والرابط بـ`?v=` يُخزَّن 30 يوماً.
>
> **المتجر لا يقرأ `products` أبداً** — فيها التكلفة والدفعات. يقرأ `catalog/{id}` (اسم، سعر،
> حالة المقاس فقط) الذي يبنيه `useCatalogPublisher` من أي جهاز موظف مفتوح، ويكتب الفرق فقط.
> أي حقل جديد في الكتالوج يمر على `toCatalog` — لا تضف تكلفة أو كمية أو مورد.
```

> **منشور فيسبوك اليومي** (`lib/social/`, `app/api/social/*`, شاشة `/social`): Make.com ينادي
> `next-product` الساعة 8 مساءً (هيدر `x-social-key` = `SOCIAL_FEED_KEY`)، ينشر الصورة والكابشن، ثم `posted`.
> الاختيار في `pick.ts` نقي ويقرأ الكتالوج العام فقط (جديد ← آخر مقاسات ← من المحل، بلا عائلتين متتاليتين).
> الكابشن يُركَّب من بنك المالك `caption-bank.ts` (نصه حرفي — لا تعدّله) عبر `compose.ts`: اختيار ثابت من
> productId + يوم الخرطوم، بلا قالب من آخر 6 ولا سؤال من آخر 4؛ القوالب التي تدّعي ما لا يثبته الكتالوج في
> `SKIPPED_TEMPLATES`. `/posted` يحفظ templateId/questionIndex/hashtagIndex. اختبار: `npm test`. الصورة `card/[id]` تُرسم
> بـ `@napi-rs/canvas` (Skia يشكّل العربي؛ Satori لا) بخطوط `assets/fonts`، وكل نص عربي يُلف بـ RLI…PDI
> لأن Skia يتجاهل `ctx.direction`. `socialPosts` يكتبها السيرفر فقط بحساب خدمة (`FIREBASE_SERVICE_ACCOUNT`،
> JWT بـ node:crypto عبر REST في `admin.ts`)؛ القواعد: قراءة للموظفين، كتابة ممنوعة. `socialExclude` على المنتج
> يمر على `toCatalog` فقط لما يكون true.

## قواعد معمارية غير قابلة للتفاوض

1. **كل عملية بيع تمر عبر `recordSale` في `src/lib/db/sales.ts` داخل Firestore transaction.**
   لا تخصم المخزون بـ `updateDoc` منفصل — هذا يسمح بالبيع الزائد عند استخدام جهازين معاً.
   **الفاتورة الواحدة تحمل أصنافاً متعددة** في `sale.items[]`، وكلها تُخصم في transaction
   **واحد**: إما تنجح الفاتورة كاملة أو لا يُكتب شيء. الأسطر تُجمَّع حسب `productId` أولاً
   فيُقرأ كل مستند منتج مرة واحدة فقط. **لا تُقسّم الفاتورة إلى عدة transactions.**
   **بدون شبكة (قرار المالك):** الشاشات لا تستدعي `recordSale` مباشرة، بل `submitSale` في
   `lib/offline/operations.ts`: يجرّب الـtransaction فوراً، وعند غياب الشبكة يحفظ العملية في
   الطابور المحلي ويعيد تشغيل **نفس** الـtransaction عند عودتها. الخصم يبقى ذرّياً لكنه **مؤجَّل**.
   كل عملية تحمل id محدداً مسبقاً، وإعادة تشغيلها لا تكرّرها (`saleRef` موجود ⇒ تخطٍّ؛ وللاستلام
   والجرد علامة `appliedOps` على المنتج). نفس الشيء للتسديد والإرجاع والاستلام والجرد وتعديل
   الكميات. الرفض (نقص مخزون…) يذهب لـ`/sync` ولسجل النشاط ولا يُحذف تلقائياً.
   **لا تنتظر `await setDoc/updateDoc` مباشرة** — Firestore لا يحل الوعد بدون سيرفر؛ استخدم
   `settle()` من `lib/offline/write.ts`. **وتعديل المنتج لا يكتب `sizes`** — الكميات تُرسل
   كفروق عبر `submitStockAdjust` لأن الشاشة تعرض المخزون بعد طرح العمليات المعلّقة.
2. **لا حذف نهائي.** المنتجات تُؤرشف (`isArchived`)، المبيعات تُرجَع (`returns`) ولا تُحذف،
   وسجل النشاط للقراءة فقط. الاستثناء الوحيد: المصروفات، ويحذفها المالك فقط.
3. **الأرقام المشتقة تُحسب من مكان واحد**: على مستوى الصنف `itemNetQty` / `itemGross` /
   `itemCost`، وعلى مستوى الفاتورة `saleGross` / `saleTotal` / `saleDue` / `saleCost` —
   كلها في `sales.ts`، والتجميعات في `analytics.ts`. لا تكرّر الحساب داخل صفحة.
   **`Sale` لم يعد يحمل `productName` أو `size` أو `qty`** — استخدم `sale.items` أو
   `saleLabel(sale)` للعرض المختصر.
4. **`costPrice` و`productName` تُلتقط كـ snapshot وقت البيع** من داخل الـ transaction، حتى لا
   يغيّر تعديلُ سعرٍ لاحقاً أرباحَ الماضي.
5. **التنبيهات على مستوى المقاس وليس المنتج.** المالك يحتاج «مقاس 43 نفد» لا «هذا الموديل منخفض».
6. **كل عملية مؤثرة تكتب في `activityLog`** عبر `logActivity` — وهي fire-and-forget: فشلها
   لا يُرجع العملية التجارية.
7. **الصور**: `makeThumbnail` في `lib/image.ts` يضغط في المتصفح إلى ≤60KB ويُخزَّن الناتج في
   `thumbData` داخل مستند المنتج — لهذا تظهر الصور بدون إنترنت. رفع Cloudinary في
   `lib/cloudinary.ts` **best-effort**: فشله يحفظ المنتج بالمصغّرة ويعرض تنبيهاً، ولا يمنع
   الحفظ. لا تُدخل Firebase Storage — يتطلب خطة Blaze مدفوعة.
   اعرض الصورة دائماً عبر `productImage(product)` لا بقراءة الحقول مباشرة.
8. **الدفعات (lots) تعيش داخل مستند المنتج** في `sizes[].lots`. القاعدة الثابتة:
   `size.qty === sum(lots[].qty)` — و`reconcileSize` في `db/products.ts` هو **المكان الوحيد**
   المسموح له ببناء هذا الرقم. سبب وجود الدفعات داخل المستند: `recordSale` يظل يقرأ ويكتب
   مستنداً واحداً فيبقى الخصم ذرّياً بلا قراءات إضافية.
9. **الخصم بـ FIFO**: `consumeFifo` تأخذ من أقدم دفعة (`receivedAt`) أولاً، والبيع يسجّل
   الدفعات المستهلكة في `sale.lots`. الربح = السعر − تكلفة الدفعات الفعلية، لا متوسط تقديري.
   الإرجاع يعيد القطع لدفعتها الأصلية عبر `takeNewest` محافظاً على `receivedAt`.
10. **رصيد العميل (إحالات + هدايا) والكوبون يُخصمان داخل نفس transaction البيع.** الترتيب ثابت:
    الأصناف ← خصم الكود ← الرصيد ← المدفوع (`validateSale`). الكود يُقيَّم مرتين بنفس الدالة
    `evaluatePromo`: في الشاشة للعرض، وداخل الـtransaction على نسخة السيرفر وهي المعتمدة، ويُستهلك
    (`uses+1`، `usedBy`، رصيد القسيمة) في نفس الكتابة. id مستند الكوبون **هو الكود نفسه**.
    بطاقة العميل العامة (بدون حساب) تُحدَّث في كل كتابة تغيّر رصيده — تحمل الاسم
    الأول والكود والرصيد **فقط**، ولا تُضاف لها حقول أخرى لأنها مقروءة لأي شخص يعرف الرقم.
    (يُقرأ مستند العميل قبل أي كتابة).
    منح المكافأة للمُحيل يتم **خارجها** عبر `awardReferralIfDue` — لأن فشل المنح قابل للتكرار،
    بينما توسيع نطاق الـtransaction يزيد احتمال فشل خصم المخزون.
11. **الفواتير**: `lib/invoice-image.ts` يرسم على canvas (PNG للواتساب)، وصفحة `/invoice/[id]`
    للطباعة وحفظ PDF من المتصفح. لا تُدخل مكتبات html2canvas/jsPDF — الحل الحالي بلا تبعيات.
12. **`/close` يقيس النقد لا الإيراد.** النقد المستلم اليوم = مدفوعات مبيعات اليوم + تسديد ديون
    قديمة (`usePaymentsBetween`)، ولا يساوي `revenue` أبداً. لا تبسّطها إلى مجموع المبيعات.
13. **`restockPriority` تُرتّب بسرعة البيع لا بالكمية.** قائمة «منخفض» وحدها ليست قرار شراء —
    مقاس نفد ويُباع 8 في الشهر أهم من مقاس نفد ولم يُبع أبداً.

## الأدوار

- **owner**: كل شيء، بما فيه التقارير وسجل النشاط وإدارة الفريق وحذف المصروفات.
- **employee**: البيع، المخزون، المبيعات، الديون، المصروفات (إضافة فقط). لا يرى التقارير ولا
  سجل النشاط. يرى هامش الربح فقط إذا فعّل له المالك `canSeeProfit`.

الحماية بثلاث طبقات: إخفاء في `nav.ts`، تحويل في `AppShell`، ومنع في `firestore.rules`.

> ⚠️ **أي تغيير في شكل مستند يجب أن يمرّ على `firestore.rules` في نفس اللحظة.** القواعد
> تذكر أسماء حقول بعينها، وقراءة حقل غير موجود ترفض القاعدة كاملة — فيتحوّل تغيير في
> النموذج إلى «ليست لديك صلاحية» لا علاقة لها بالصلاحيات. حدث هذا فعلاً عند تحويل البيع
> إلى سلة: توقف تسديد الديون والإرجاع معاً. **وتذكّر أن نشر القواعد خطوة يدوية منفصلة.**

أول حساب يدخل بالبريد الموجود في `NEXT_PUBLIC_OWNER_EMAIL` يُمنح دور المالك تلقائياً — وهذه
القيمة يجب أن تطابق `ownerEmail()` داخل `firestore.rules`.

## الهوية البصرية

- **اللوغو**: MTOZERO — تدرّج أزرق سماوي `#1B9BE8` ← بنفسجي `#7E33D4`. مبني SVG في
  `components/layout/Brand.tsx` (لا PNG). التدرّج **للعلامة فقط** — ممنوع في الخلفيات.
- **الاتجاه: «دفتر المحل»** — ورق فاتح دافي هو الافتراضي (يُقرأ في الشمس)، والليلي خيار. فواصل
  متقطّعة زي الإيصال (`.perf`, `.perf-rows`)، عناوين أقسام بخط ممتد (`.ledger-head`, `SectionTitle`)،
  وبطاقة «تذكرة» بحواف مقصوصة (`.ticket`) للأشياء اللي هي فاتورة فعلاً فقط، وختم (`.stamp`) للحالة.
- **كل الألوان متغيرات CSS في `globals.css`** (فاتح و`.dark`). استخدم الأدوار لا الدرجات:
  `bg-page` / `bg-surface` / `bg-sunken`، `border-line` / `border-line-strong`، `text-fg` / `fg-2` / `fg-3`.
  لا تكتب أزواج `dark:` جديدة — الدور يعرف قيمته في الوضعين.
- لون المال والإجراء: فوشيا `brand-500` — `#C2306E` على الورق (يحقق 4.5:1) و`#E84B8A` ليلاً.
  **للمال والإجراءات فقط**؛ الاختيار (فلتر، مقاس، تبويب) يكون «ختم حبر»: `bg-fg text-page` (`Pill`).
- لون الهوية: `accent-500` (أزرق اللوغو) — لكل ما يتحدث عن العلامة لا عن إجراء.
- الخطوط: **Cairo** (700–900) للعناوين، **IBM Plex Sans Arabic** للنصوص والأرقام.
- كل رقم مالي أو كمية يأخذ `tnum` + `font-display` بحجم كبير — النظام يُقرأ أثناء البيع لا للتأمل.
- الأيقونات في `ui/Icons.tsx` **مرسومة خصيصاً**: مصمتة بقصّات (`Solid`)، والخطية فقط للأسهم و×/+.
  لا تستورد مكتبة أيقونات. المقاس المتوفر والنافذ لهما **شكلان مختلفان** (مصمت مقابل متقطّع).
- أزرار: `primary` (فوشيا) لما يحرّك فلوس، `ink` للإجراء القوي المحايد، `secondary/ghost` للباقي.
  الكمية دائماً بـ`Stepper`. أهداف اللمس ≥ 44px والحقول 48px.
- ممنوع: gradients في الخلفيات، بطاقات إحصائية متطابقة، `shadow-xl`/`rounded-2xl`، إيموجي كأيقونات.

**أهم شاشة في النظام هي `/sell`.** أي تعديل عليها يجب ألا يزيد عدد النقرات: منتج ← مقاس ← تأكيد.

## أوامر

```bash
npm run dev        # تشغيل محلي
npm run build      # بناء الإنتاج
npm run typecheck  # tsc --noEmit
npm run lint
node scripts/generate-icons.mjs   # إعادة توليد أيقونات PWA
```

الإعداد الكامل لـ Firebase في `docs/SETUP.md`. حالات الاختبار الحرجة في `docs/TESTING.md`.

## متبقٍ (Phase 2)

المقترحات المرتّبة بالعائد في `docs/PROPOSALS.md`، والقديم في نهاية `README.md` — أهمه: Barcode/QR، النسخ الاحتياطي التلقائي الأسبوعي،
وصفحة طلبات التوريد.


## سجل منع تكرار عمليات المخزون

عمليات الاستلام وتعديل الكميات والجرد تستخدم إيصالات دائمة في
`stockOperationReceipts/{encodedProductId__encodedOperationId}`. يجب أن يتم
تعديل مستند المنتج وإنشاء الإيصال داخل Firestore transaction واحدة عبر
`applyStockOperation` في `db/products.ts`. لا تستبدل هذا السجل برفع حد
`appliedOps` أو بإزالة الحد؛ `appliedOps` (آخر 40 معرفاً) يبقى للتوافق مع
العمليات القديمة التي لم يكن لها إيصال. عند replay قديم موجود في `appliedOps`
دون إيصال، لا تُعدّل الكمية، بل أنشئ الإيصال داخل المعاملة.

الإيصالات غير قابلة للتعديل أو الحذف، وقواعدها موجودة في `firestore.rules`.
تحتوي بيانات تقنية محدودة فقط. سجل النشاط `activityLog` يظل fire-and-forget
وbest-effort، ولا تعتبر إعادة استدعائه ضماناً لكتابة سجل تدقيق دائم أو جزءاً
من ذرية تعديل المخزون.


## مخزون وأسعار الفروع

- `branchProducts/{branchId}__{productId}` هو مصدر سعر البيع والتوفر وحد التنبيه الخاص بالفرع. المالك وحده ينشئ أو يعدل هذه السجلات.
- `inventory/{branchId}__{productId}` هو مخزون الفرع، ويحتفظ بمقاساته ودفعات FIFO في المستند نفسه.
- استخدم `applyBranchInventoryOperation` في `db/branch-inventory.ts` لأي حركة مخزون جديدة على النموذج الفرعي؛ تعديل inventory وإيصال العملية الدائم يجب أن يكونا في Firestore transaction واحدة.
- لا تربط شاشات البيع أو الاستلام أو الجرد بالنموذج الجديد جزئياً. يجب تحويل جميع مسارات القراءة والكتابة ذات الصلة معاً، ثم اختبار offline/outbox وFirestore Emulator قبل cutover.
- قواعد `inventory` تسمح بالقراءة والكتابة داخل الفرع الموثوق فقط، وتمنع تغيير branchId أو productId في التحديث. قواعد `branchProducts` تسمح للمالك وحده بإدارة الأسعار.
- لا تعتبر وجود API أو قواعد البيانات الجديدة دليلاً على اكتمال الترحيل؛ `products` القديمة ما زالت مستخدمة في مسارات التشغيل الحالية.


## تحويلات المخزون

- استخدم `src/lib/db/stock-transfers.ts` كطبقة المعاملات لتحويل المخزون، ولا تنفذ خصماً أو إضافة منفصلة خارج معاملة حالة التحويل.
- الطلب لا يخصم المخزون. الاعتماد يكون للمالك أو مدير الفرع المستقبِل المعيّن في `branches.managerUid`.
- الإرسال يخصم FIFO من مخزون المصدر ويثبت الحالة والدفعات داخل المعاملة نفسها.
- الاستلام يضيف فقط الكميات المستلمة فعلياً إلى الوجهة، ويدعم الاستلام الجزئي. كل استلام جزئي يجب أن يحمل operationId ثابتاً لإيقاف replay.
- لا تضف مصروف النقل إلى تكلفة lot؛ سجله لاحقاً كمصروف لوجستي منفصل.
- أحداث التحويل غير قابلة للتعديل أو الحذف. قواعد Firestore تتحقق من صلاحية كل انتقال حالة.
- الخدمات جاهزة كطبقة بيانات أولية فقط؛ لا تدّعِ أن واجهة التحويلات أو التشغيل اليومي اكتمل قبل بناء الواجهة واختبار Emulator.


## واجهات تعدد الفروع

- `/transfers` هي شاشة طلبات التحويل. لا تنفذ تغيير حالة من الواجهة مباشرة؛ استخدم دوال `stock-transfers.ts` المعاملاتية.
- `/branch-pricing` للمالك فقط وتدير سجلات `branchProducts`، ولا تعني أن سعر البيع الحالي أصبح branch-scoped.
- صفحة الفريق تعيّن مدير الفرع عبر `branches.managerUid`. يجب أن يكون المستخدم موظفاً نشطاً تابعاً للفرع نفسه.
- المالك يرى كل التحويلات، والموظف يرى طلبات فرعه فقط.


- `receiveBranchInventory` و`adjustBranchInventory` هما مسارا الاستلام والتعديل للمخزون الجديد. كلاهما يستخدم إيصالات دائمة keyed by branch/product/op، ويحافظ على invariant `qty === sum(lots.qty)`.
- لا تستبدل `applyReceive` أو مسارات `products` القديمة جزئياً؛ يجب أن تتم عملية cutover للشحنات والجرد والبيع والمزامنة معاً.


## نطاق واجهات الموظفين حسب الفرع

- شاشة `/sales` تعرض للموظف سجلات فرعه فقط؛ السجلات القديمة بلا `branchId` تعامل كالأبيض عبر `mapSale`.
- شاشة `/expenses` تعرض للموظف مصروفات فرعه فقط.
- شاشة `/debts` تعرض للموظف الديون التابعة لفرعه فقط.
- لوحة `/dashboard` تحسب مؤشرات المبيعات والديون والمصروفات للموظف من فرعه فقط؛ شاشة البيع تستخدم branchProducts وinventory للفروع غير البيضاء، بينما بعض مؤشرات المخزون العامة ما زالت من المسار المركزي القديم.
- شاشة `/customers` تعرض عملاء الفرع، وتعرض الإحالات العالمية التي يكون أحد طرفيها من الفرع؛ إرسال العرض الجماعي يأخذ القائمة المرئية فقط.
- شاشة `/close` تحسب المبيعات والتسديدات والمرتجعات والمصروفات من فرع الموظف فقط.
- المالك ما زال يرى العرض المجمع في هذه الشاشات؛ لا يوجد بعد محدد سياق فرع للمالك.
- هذا نطاق واجهة وليس عزل Firestore: الاستعلامات ما زالت تقرأ المجموعات، وقواعد القراءة لم تكتمل. لا تقدمه كضمان أمني أو كجاهزية لتشغيل أم درمان. راجع اختبار 25 في `docs/TESTING.md`.


### رفض وإلغاء تحويل المخزون

- الطلب pending يمكن رفضه بواسطة المالك أو مدير الفرع المستقبِل فقط.
- الطلب pending أو approved يمكن إلغاؤه بواسطة المالك أو موظف الفرع المصدر؛ لا يمكن إلغاء تحويل بعد الشحن.
- كل رفض أو إلغاء يحدّث وثيقة التحويل ويكتب حدثاً ثابتاً في نفس Firestore transaction.
- شاشة الاستلام تسمح بإدخال كمية فعلية مستقلة لكل مقاس؛ لا تفترض استلام كل المتبقي. المسار يرفض السالب والكسور وما يتجاوز المتبقي.
- لا يتغير المخزون عند الرفض أو الإلغاء لأن الخصم يحدث عند الشحن فقط.
- قواعد Firestore تتحقق من هوية الفاعل والانتقال المسموح ومفاتيح الحقول المتغيرة. اختبارات الحالة 26 مطلوبة على Emulator.


### فحص سلامة بيانات الفروع قبل قواعد القراءة

- /branch-data-migration شاشة مالك للقراءة فقط؛ تفحص branchId في العملاء والمبيعات والتسديدات والمرتجعات والمصروفات والشحنات والجرد والطلبات ومخزون الفروع وأسعارها، وتراجع مراجع فرعي المصدر والوجهة في التحويلات.
- تفحص روابط المبيعات بالعملاء، والتسديدات/المرتجعات بالفواتير، والإحالات العالمية وأرقام الهواتف وأكواد الإحالة المكررة.
- السجلات القديمة بلا branchId تُحسب للأبيض، ولا تُكتب أو تُصلح من المعاينة.
- هذه المعاينة ليست ترحيلاً ولا تغطي الشحنات والجرد والطلبات والمخزون؛ لا تنشر قواعد قراءة مقيدة اعتماداً عليها وحدها.
- راجع الحالة 28 في docs/TESTING.md قبل أي cutover.


- فحص `/branch-data-migration` يتحقق أيضاً من مفاتيح inventory وbranchProducts، وجود المنتج المركزي، وتطابق qty مع مجموع lots عند وجود تفاصيل الدفعات. هذه معاينة فقط ولا تصلح بيانات المخزون.


### مزامنة Offline للمالك المركزي

- `useSyncDriver` يستقبل `branchId: null` للمالك المركزي، ويطلب مزامنة Outbox لكل فرع نشط من `branches`؛ الموظف يزامن فرعه فقط.
- كل عنصر Outbox يحتفظ بـ `branchId` الأصلي، ولا يجوز إعادة تعيينه عند تبديل سياق الواجهة.
- البيع والمرتجعات للفروع غير البيضاء يقرآن ويكتبان inventory وbranchProducts داخل معاملات ذرية مع إيصالات دائمة؛ الأبيض ما زال على products القديم. الاستلام والجرد والتعديل عبر المسارات القديمة ما زالت محمية ومقفلة للفروع الجديدة.

## Branch-scoped sales and returns

- For non-El Obeid branches, the sale screen builds sellable products from central product identity plus that branch's `branchProducts` price/availability and `inventory` sizes/lots. El Obeid continues using the legacy `products` path until its stock migration.
- `recordSale` reads branch price and inventory inside the Firestore transaction, consumes FIFO from the selected branch, writes the sale, updates `appliedOps`, and writes one durable `stockOperationReceipts` receipt per product in the same transaction. The branch list price is authoritative; a lower counter price is allowed, a higher price is rejected.
- `recordReturn` restores the consumed original lots to the sale's branch inventory and writes its durable receipt in the same transaction. El Obeid returns continue to restore legacy products.
- Offline sale and return entries preserve their original branchId and replay through the same branch-aware transaction. A sale document or return document with the same operation id makes a retry a no-op.
- The receipt rules allow operation types `sale` and `return` only when the after-state inventory contains the operation id. Do not remove receipts or `appliedOps`.
- Shipment receiving and physical stock counts now write to branch `inventory` for non-El Obeid actors, preserving FIFO lots and durable receipts. The owner selects a shipment branch; employee shipments stay on their assigned branch. Product-form stock adjustment still uses the legacy products path and remains blocked for non-El Obeid actors. The `stockCounts`, `shipments`, and `shipmentGroups` list reads remain broad temporarily because their existing hooks load whole collections; the pages filter display by branch, which is not an authorization boundary.
- No Firebase Emulator run has yet verified these transactions or rules. Do not claim production readiness; test cases 32–40 in `docs/TESTING.md` are required.

- `/branch-inventory` is an owner-only manual quantity editor using `adjustBranchInventory`. Increases create a new manual lot at the entered unit cost; decreases remove quantity from that branch's lots. It remains separate from shipment receiving and physical stock counts, and does not migrate old El Obeid stock. Test case 36.

### هوية العميل وبطاقته العامة عبر الفروع

- رقم الهاتف فريد داخل الفرع فقط؛ يسمح بوجود سجل عميل مستقل بنفس الرقم في فرع آخر.
- `findCustomerByPhone` يحدد الفرع، بينما `findCustomerByCode` عالمي حتى تعمل الإحالة بين الفروع.
- بطاقات الأبيض القديمة تبقى `cards/{phone}`، وبطاقات الفروع الأخرى تستخدم `cards/{branchId}__{phone}`. `getCard` و`publishCard` و`publishAllCards` يجب أن تحمل branchId، وروابط `/card` تمرره في معامل `b`.
- عند نقل البطاقات القديمة للفروع الأخرى، شغّل «تجهيز بطاقات العملاء» من حساب المالك. يحذف الترحيل المفتاح القديم phone-only فقط إذا لم يوجد عميل في الأبيض بنفس الرقم؛ أما الرقم المشترك فيبقى مفتاح الأبيض ويُنشأ له مفتاح فرعي مستقل للفرع الآخر.
- أكواد الإحالة للفروع الجديدة تتضمن وسم الفرع، لكن الإحالة نفسها تظل عالمية وغير مقيدة بتطابق الفرعين.
- راجع الحالة 37 في `docs/TESTING.md`.
- شاشة `/sell` تتيح للمالك اختيار فرع البيع، وتبدأ بالأبيض؛ تغيير الفرع يمسح مسودة الفاتورة. الموظف لا يبدل فرعه. `CustomerBlock` يفلتر اقتراحات العملاء ويبحث عن الهاتف داخل فرع البيع، بينما كود الإحالة يظل عالمياً. اختبر الحالة 38.
- `/stocktake` lets the owner select a branch; staff are pinned to their assigned branch. Non-El Obeid counts use `inventory` and durable stock-count receipts; El Obeid remains on `products`. See test case 39. This is not yet emulator-verified.

- `/shipments` lets the owner select a branch; staff are pinned to their branch. New shipments and groups carry `branchId`, and receiving for non-El Obeid writes FIFO lots to `inventory` via `receiveBranchInventory`. The old El Obeid flow remains on `products`. Test case 40; no Emulator verification yet.


### استعلامات البيانات للفروع الجديدة

- Hooks المبيعات والديون والتسديدات والمرتجعات والمصروفات والعملاء تضيف شرط `branchId` لموظف أي فرع غير الأبيض، ولا تبدأ القراءة قبل تحميل profile.
- الأبيض يظل على القراءة الواسعة مؤقتاً لأن السجلات القديمة بلا `branchId` يجب أن تظل ظاهرة فيه؛ المالك يقرأ كل الفروع.
- هذا تحسين لنطاق الاستعلام وتقليل البيانات المحمّلة في واجهة الفروع الجديدة، وليس بديلاً عن قواعد Firestore. قواعد القراءة ما زالت واسعة حتى يكتمل ترحيل السجلات القديمة واختبارات Emulator.


### حماية محفظة الإحالة العابرة للفروع

- تحديث محفظة محيل من فرع آخر لا يقبل إلا مع إنشاء سجل إحالة جديد في نفس Firestore transaction.
- `lastReferralSaleId` يربط تحديث العميل بوثيقة الإحالة، وقواعد العميل تتحقق عبر `getAfter` من هوية المحيل والفرع وقيمة الزيادة، وترفض إعادة استخدام saleId موجود.
- قواعد إنشاء الإحالة تتحقق من الفاتورة الأولى والعميلين والفرعين ومطابقة reward لإعداد `settings/shop`.
- هذا لا يغلق بعد كل أشكال التلاعب المالي داخل الفرع نفسه، ولا بديل عن اختبار Firebase Emulator. راجع الحالتين 45 و49.

- Shipment, shipment-group, and stock-count history hooks now also add a branch filter for non-El Obeid employees and wait for the authenticated profile. El Obeid and owner views remain broad until legacy backfill and query migration are complete.

- سجل الإحالات للموظف في الفروع الجديدة يستعلم بفرعه كـ referrerBranchId أو referredBranchId، لذلك تبقى الإحالات العابرة للفروع مرئية للطرفين دون تحميل السجل العالمي كله. المالك والأبيض يبقيان على القراءة الشاملة حتى اكتمال ترحيل legacy.

- Shipment code generation uses the full branch prefix outside El Obeid; this keeps codes unique across branch-local shipment history queries while preserving existing El Obeid codes.


### Website order branch ownership

- StoreOrder carries branchId; legacy orders without it map to El Obeid.
- The public checkout currently creates El Obeid orders only. Do not accept a browser-supplied branchId until public catalog prices and availability are loaded from that branch's branchProducts/inventory.
- Non-El Obeid staff order queries are filtered by branchId; order list rules and status updates enforce branch access. El Obeid retains its legacy broad query until historical orders are backfilled.
- Delivering an order requires the actor's operational branch to match the order branch, preventing stock deduction from the wrong branch.
- Branch choice and atomic online inventory reservation remain outstanding.

- Order updates are limited in Firestore rules to valid forward workflow transitions and audit fields. Order lines, customer details, totals, prices, and branch ownership are immutable after creation; delivered status requires a saleId.

- Public Firestore order creation is denied. All website orders must pass through `/api/orders`, which recalculates prices and availability server-side and writes with the service account. Keep the service-account key server-only.


### Branch read isolation

- New-branch employees are restricted by Firestore Rules to their own sales, debt payments, returns, expenses, shipments, shipment groups, and stock counts; the corresponding hooks add matching branch filters.
- Referral reads are limited to records where the employee's branch is either the referrer or referred branch, preserving cross-branch referrals.
- Owner reads remain global. El Obeid retains broad legacy reads until a verified backfill.
- Customer reads remain broader for now because global referral-code lookup reads customer documents directly. Do not tighten customer rules until referral-code lookup is moved to a minimal public code index or trusted endpoint.


### Branch read isolation

- New-branch employees are restricted by Firestore Rules to their own sales, debt payments, returns, expenses, shipments, shipment groups, and stock counts; the corresponding hooks add matching branch filters.
- Referral reads are limited to records where the employee's branch is either the referrer or referred branch, preserving cross-branch referrals.
- Owner reads remain global. El Obeid retains broad legacy reads until a verified backfill.
- Customer reads remain broader for now because global referral-code lookup reads customer documents directly. Do not tighten customer rules until referral-code lookup is moved to a minimal public code index or trusted endpoint.


- Offline outbox entries store branchId separately from their actor. During replay, reconstruct the customer-operation actor with `{ ...entry.actor, branchId: entry.branchId }`; never infer the branch from the currently signed-in user.
