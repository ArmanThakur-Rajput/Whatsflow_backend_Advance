# SaaS multi-tenant changes (backend)

## 1. Tenant (org) filter - ab har jagah
| Area | Pehle | Ab |
|---|---|---|
| Property CRUD, stats, explore, photos, share-link, export | koi filter nahi (sab clients ka data mix) | har query me `tenantId` |
| Property master data (locations/amenities) | global | per client |
| Property import / duplicate check / export | global | per client |
| `request_notif` list/complete + daily notifier | global | per client (`tenantId` field zaroori) |
| `PUT property` | `$set: req.body` (tenantId/photos overwrite ho sakta tha) | protected fields strip |
| Public `/properties/:id/gallery` | koi bhi id se kisi bhi client ki property khulti thi | **REMOVED**; sirf token link `/share/:token` |
| Share page brand + phone | "Kin Property Management" + 7498366577 hardcoded | per client (`brandName`, `contactPhone`) |
| Property photos in R2 | `properties/<uuid>` | `properties/<tenantId>/<uuid>` |
| `Property`, `PropertyMasterData` model | `tenantId: String` optional | `ObjectId`, required, indexed |
Lead / Admin / Visit / Notification / Schedule / CustomField controllers audit kiye: pehle se tenant-scoped the, change nahi.
`requireTenant` middleware property + property-requests routes par (defense in depth).

## 2. Server-side lock (super admin control)
- `Account`: `expiresAt` (null = kabhi expire nahi), `graceDays` (default 3), `brandName`, `contactPhone`, `notes`.
- `middleware/auth.js` har request par check: org inactive -> 403 `ORG_INACTIVE`; expired (grace ke baad) -> 403 `SUBSCRIPTION_EXPIRED`.
- Login par bhi same check; login response me `subscription: { expiresAt, graceDays, brandName }` (app banner ke liye).
- Locked/expired client ke **public share links bhi band**; property-request notifier, visitor notifier aur midnight scheduler unko skip karte hain.
- Naya endpoint: `PATCH /api/super-admin/organizations/:id`
  `{ extendMonths: 1 }` = "payment received" (max(now, current expiry) se aage badhata hai)
  `{ expiresAt: "2026-12-22" | null, graceDays, brandName, contactPhone, notes, name, businessType }`
- `/test-visitor` (bina auth ka route) hata diya.
- Super admin se admin banate time default password `admin123` hata diya: random password banta hai, response me `generatedPassword` (ek baar dikhta hai).

## 3. DEPLOY ORDER (zaroori)
1. Code deploy karo.
2. **Turant** migration chalao, warna purani properties kisi ko nahi dikhengi:
   `LEGACY_TENANT_ID=<purane client ka Account _id> node scripts/migrate-property-tenant.js`  (dry run)
   `... --apply`   (asli write + indexes)
3. Super admin se har client ka `brandName` aur `contactPhone` set karo (share page par dikhega).
4. Jo system `request_notif` me documents likhta hai (form/n8n), usse **`tenantId` bhi likhwao**, warna wo requests kisi ko nahi dikhengi.
5. (optional) env `DEFAULT_AGENT_PHONE` fallback ke liye.

## 4. App (frontend) me abhi karna baaki
- `403 + code` handle karo: `SUBSCRIPTION_EXPIRED` / `ORG_INACTIVE` -> "Contact support" screen (security server par hai, ye sirf message hai).
- Login response ka `subscription.expiresAt` se "plan X din me expire" banner.
- Super admin screen me `PATCH /organizations/:id` ke buttons ("Payment received", expiry, brand, phone).

## 5. Tests (tests/)
Mock DB ke saath chalte hain (real Mongo nahi): `NODE_PATH=<node_modules> node tests/tenant-isolation.test.js`
- 16 property handlers: har query me tenantId, body se tenantId/photos overwrite nahi.
- Share page: brand/phone per client, locked/expired = 404, legacy id route = 404.

## 6. Line-by-line verify kiya (grep se nahi, code padh ke)
| Feature | Result |
|---|---|
| Lead CSV import (duplicate check, round-robin, custom fields) | pehle se tenant-scoped, change nahi |
| Lead CSV export | pehle se tenant-scoped, change nahi |
| Send notification (all / single user) | pehle se tenant-scoped (single user bhi `_id + tenantId`), change nahi |
| Visitor notifier (eve / 1-hour / outcome prompt / visit-change) | recipients sirf lead ke apne client ke users the (leak nahi) |
| **Fix:** visitor notifier + midnight scheduler | ab sirf **live clients** (active + non-expired) process hote hain: `utils/liveTenants.js` |

## 7. Dobara poora audit (190 DB queries, har route, mass-assignment, auth/JWT/CORS)
Sab tenant-scoped nikle (super admin ke cross-tenant queries jaan-boojh kar hain; notifier claims `_id` se hote hain jo already tenant-scoped lead se aati hai). Routes: sirf `/auth/login` aur `/property-crm/share/:token` public. `assignLead`, `createLead`, notification send: body se aaya user id bhi `tenantId` ke saath verify hota hai. JWT user DB se load hota hai (token ke tenantId par bharosa nahi).
Riva route me koi DB query hi nahi hai, aur wo `auth` ke peeche hai (locked client wahan bhi block).

**Is audit me mila aur fix kiya: push token leak**
Push tokens kabhi hataye nahi jate the. Phone pehle Client X ke user ke saath login tha, phir Client Y ke user se login kiya, to X ki notifications (lead naam + phone) us phone par aati rehti thi.
- `POST /auth/push-token`: token ab baaki sab users se (kisi bhi client ke) hat jata hai, phir is user ko milta hai.
- Naya `DELETE /auth/push-token` (logout par call hota hai).
- Push token + body ka `console.log` hata diya.
**Frontend patch** (`frontend-patch/src/store/`): logout par push token delete + saare client stores (leads, admin, property, notifications...) reset. `authStore.ts` replace karo, `resetStores.ts` naya file.

## 8. Abhi bhi baaki (jaan-boojh kar nahi kiya / tumhara decision)
- `deleteAdmin` (super admin): admin delete hota hai par uska Account, employees, leads rehte hain (orphan, employees login kar sakte hain). Client band karna ho to org toggle (lock) use karo. Chaho to "last admin delete nahi hoga" guard laga dena.
- `User.email` poore system me unique hai, to client A ka admin employee add karte time "Email already exists" se pata chal sakta hai ki wo email kisi aur client me hai (sirf existence, data nahi).
- Employee limit / Riva AI usage limit abhi nahi.
- Tests mock DB ke saath hain; real MongoDB + migration staging par ek baar chala ke dekh lena.
- `propertyController.js` (unused, bina filter ka) package se hata diya.
