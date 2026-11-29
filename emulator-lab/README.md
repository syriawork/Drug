# مختبر المحاكي المعزول — Stage 3 / Stage 34C (Auth, Firestore and Functions)

هذا المجلد بيئة اختبار **معزولة تمامًا** للتحقق من أن تطبيق سطح المكتب يعمل عبر Firestore REST وبصلاحيات **قواعد أمان Firestore** الخاصة بمشروع الأندرويد.

## قواعد العزل

| القاعدة | التفصيل |
| --- | --- |
| لا تعديل على مشروع الأندرويد | `firestore.rules` هنا **نسخة** تُقارَن ببصمة SHA-256 مع الملف الأصلي قبل أي تشغيل؛ أي اختلاف يوقف التشغيل. |
| لا تعديل على إعدادات الإنتاج | لا يوجد أي مشروع Firebase إنتاجي؛ المعرّف `demo-drug-manager-stage3` لا يمكن أن يُحلَّ إلا محليًا. |
| لا تبعيات في تطبيق سطح المكتب | أدوات المحاكي مثبّتة في `tools/` بملف `package.json` مستقل، و`package.json` الخاص بالتطبيق يبقى بلا تبعيات وقت تشغيل. |
| منافذ محلية فقط | Auth على `127.0.0.1:9099` و Firestore على `127.0.0.1:8080` و Functions على `127.0.0.1:5001`؛ تبعيات Gen 2 الداخلية Eventarc على `127.0.0.1:9299` و Cloud Tasks على `127.0.0.1:9499` و UI معطّل. |
| معرف مشروع تجريبي فقط | `LAB_PROJECT_ID` يجب أن يبدأ بـ `demo-`؛ الافتراضي `demo-drug-manager-stage3`. |

## المتطلبات

- Node.js 20+ (تم التحقق على 24.19.0)
- Java 17+ (مطلوب لمحاكي Firestore الرسمي؛ تم التحقق على OpenJDK 17.0.18)
- اتصال شبكة أول مرة فقط (لتنزيل أدوات المحاكي وجرّة Firestore إن لم تكن مُخزَّنة)

## التشغيل

```powershell
# من جذر مشروع drug-manager
npm run emulator:setup     # تثبيت firebase-tools داخل tools/ (مرة واحدة)
npm run test:emulator      # بناء + تشغيل المحاكيات + اختبارات الأمان + إيقاف تلقائي
npm --prefix functions run test:emulator # اختبارات callable authorization عبر المحاكيات الثلاثة وتبعيات Gen 2
```

أو يدويًا:

```powershell
npm run emulator:start     # تشغيل Auth + Firestore + Functions في المقدمة؛ Ctrl+C في النافذة نفسها للإيقاف
# في نافذة أخرى:
$env:FIREBASE_AUTH_EMULATOR_HOST='127.0.0.1:9099'
$env:FIRESTORE_EMULATOR_HOST='127.0.0.1:8080'
$env:FIREBASE_PROJECT_ID='demo-drug-manager-stage3'
node --test dist/tests/firestore-rules-emulator.test.js
```

## ما الذي يثبته هذا المختبر

- كل تأكيد أمني هو طلب HTTP حقيقي إلى محاكي Firestore الرسمي برمز Firebase ID حقيقي صادر عن محاكي Auth الرسمي.
- لا محاكاة لاستجابات Firestore ولا خادم وهمي ولا تقييم قواعد في TypeScript.
- يطبع المشغّل جدول قرارات كامل (اسم الحالة، الفاعل، الطلب، المتوقع، المرصود) عبر `t.diagnostic`.

## ملفات

| الملف | الدور |
| --- | --- |
| `firebase.json` | إعداد المحاكيات المعزول (auth + firestore + functions + تبعيات gen2 المحلية) |
| `firestore.rules` | نسخة مطابقة لقواعد مشروع الأندرويد |
| `tools/` | تثبيت معزول لـ `firebase-tools` (غير مشمول في Git) |
| `scripts/lab-paths.mjs` | المسارات والمنافذ ومعرّف المشروع |
| `scripts/start.mjs` | تشغيل المحاكيات يدويًا |
| `scripts/run-functions-authorization-tests.mjs` | تشغيل اختبار callable عبر `emulators:exec`؛ الإيقاف تلقائي للمحاكيات التي بدأها |
| `scripts/run-emulator-tests.mjs` | التحقق من بصمة القواعد ثم تشغيل الاختبار عبر `emulators:exec` |

## هوية قواعد Phase 0 (نشر مشترك بين العميلين)

`emulator-lab/firestore.rules` وملف `firestore.rules` في مشروع الأندرويد هما **نفس نص Phase 0** بايتًا ببايت، وهو نص المرشح المعتمد في `emulator-lab/candidates/firestore.rules.phase0`. الإعدادان `firebase.json` في المستودعين يشيران إلى هذا الملف عبر `firestore.rules`، لذا فإن أي `firebase deploy --only firestore:rules` من أي من العميلين يرفع النص نفسه.

| العنصر | القيمة |
| --- | --- |
| SHA-256 | `5d2c42178a52370bc87b752ff19b68021bbed9aa8ef614a7889dee0b753166d8` |
| الحجم / الأسطر | 6 822 بايت / 158 سطرًا (CRLF) |
| مسار نشر سطح المكتب | `emulator-lab/firestore.rules` (عبر `firebase.json` → `firestore.rules`) |
| مسار نشر الأندرويد | `mobile/drug/firestore.rules` (عبر `firebase.json` → `firestore.rules`) |
| خط أساس تاريخي محفوظ للاختبارات | `emulator-lab/fixtures/firestore.rules.deployed-2026-11-01` — `1fa3c607…` |

في 2026-11-28، نشر Firebase CLI المرشح إلى `drug-ordering-system` بعد موافقة المالك. تحقّق CLI من تجميع القواعد وأعلن نجاح إطلاقها إلى `cloud.firestore`؛ SHA-256 للمرشح `5d2c4217…753166d8`. لم يُسترجع الإصدار المنشور لاحقًا عبر Rules API للتحقق بايتًا ببايت. نص Console الذي أرسله المالك قبل النشر لم يتضمن قيود حقول التسجيل؛ المرشح يضيف قائمة الحقول الستة والتحقق من نوع الاسم والرقم الوظيفي وطولهما، لكنه لا يضمن تفرّد الرقم الوظيفي ولا يتضمن Phase 1 أو Phase 2. لم تُجرَ اختبارات تسجيل أو طلبات على الإنتاج بعد النشر.
