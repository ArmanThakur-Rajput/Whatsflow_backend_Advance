/**
 * ONE-TIME migration: attach existing (pre-SaaS) data to its owning client.
 *
 * Before this change, Property / PropertyMasterData / request_notif had no usable
 * tenantId, so every client would have seen the same data. Run this ONCE, after
 * deploying the new code, to hand all existing data to the client that owned it.
 *
 *   LEGACY_TENANT_ID=<Account _id of the first/only client> \
 *   node scripts/migrate-property-tenant.js            # dry run (changes nothing)
 *   ... node scripts/migrate-property-tenant.js --apply  # really writes
 *
 * Find the Account id in MongoDB (accounts collection) or via GET /api/super-admin/organizations.
 */
require('dotenv').config();
const mongoose = require('mongoose');

(async () => {
  const apply = process.argv.includes('--apply');
  const legacy = process.env.LEGACY_TENANT_ID;
  if (!legacy || !mongoose.isValidObjectId(legacy)) {
    console.error('Set LEGACY_TENANT_ID to a valid Account _id'); process.exit(1);
  }
  await mongoose.connect(process.env.MONGO_URI || process.env.MONGODB_URI);
  const db = mongoose.connection.db;
  const acc = await db.collection('accounts').findOne({ _id: new mongoose.Types.ObjectId(legacy) });
  if (!acc) { console.error('No Account with that id'); process.exit(1); }
  const oid = acc._id;
  console.log(`${apply ? 'APPLY' : 'DRY RUN'} -> assigning legacy data to "${acc.name}" (${oid})`);

  for (const col of ['properties', 'propertymasterdatas', 'request_notif']) {
    const c = db.collection(col);
    const missing = await c.countDocuments({ $or: [{ tenantId: { $exists: false } }, { tenantId: null }, { tenantId: '' }] });
    // string ids that are valid ObjectIds -> convert
    const strings = await c.find({ tenantId: { $type: 'string', $regex: /^[a-f0-9]{24}$/i } }).project({ _id: 1, tenantId: 1 }).toArray();
    console.log(`${col}: ${missing} without tenantId, ${strings.length} string tenantIds to convert`);
    if (!apply) continue;
    if (missing) await c.updateMany({ $or: [{ tenantId: { $exists: false } }, { tenantId: null }, { tenantId: '' }] }, { $set: { tenantId: oid } });
    for (const d of strings) await c.updateOne({ _id: d._id }, { $set: { tenantId: new mongoose.Types.ObjectId(d.tenantId) } });
  }

  if (apply) {
    // Rebuild tenant-aware indexes from the models.
    require('../src/models/Property.model'); require('../src/models/PropertyMasterData.model');
    await mongoose.model('Property').syncIndexes();
    await mongoose.model('PropertyMasterData').syncIndexes();
    console.log('Indexes synced.');
  }
  console.log(apply ? 'Done.' : 'Dry run only. Re-run with --apply to write.');
  await mongoose.disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
