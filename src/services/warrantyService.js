const WarrantyConfig = require('../models/WarrantyConfig');

const GLOBAL_KEY = 'GLOBAL_WARRANTY';

async function getOrCreateWarrantyConfig() {
  let doc = await WarrantyConfig.findOne({ configKey: GLOBAL_KEY }).lean();
  if (!doc) {
    const initialDefault = Number(process.env.INITIAL_WARRANTY_DAYS);
    const safeDays = Number.isInteger(initialDefault) && initialDefault >= 0 && initialDefault <= 365 ? initialDefault : 7;
    const created = await WarrantyConfig.create({
      configKey: GLOBAL_KEY,
      enabled: true,
      defaultWarrantyDays: safeDays,
      categoryOverrides: [],
      serviceOverrides: [],
      effectiveFrom: new Date(0),
      updatedBy: 'system',
      updatedByName: 'System Default',
      auditHistory: [],
    });
    doc = created.toObject();
  }
  return doc;
}

/**
 * Resolves the applicable warranty policy for a booking without mutating historical records.
 * Applies configured overrides only when bookingReferenceDate >= config.effectiveFrom.
 */
async function resolveApplicableWarrantyPolicy(serviceName = '', categoryName = '', bookingReferenceDate = new Date()) {
  const cfg = await getOrCreateWarrantyConfig();
  const refTime = new Date(bookingReferenceDate || Date.now()).getTime();
  const effectiveTime = cfg.effectiveFrom ? new Date(cfg.effectiveFrom).getTime() : 0;

  // If booking predates the current policy's effectiveFrom, preserve standard baseline
  if (Number.isFinite(refTime) && Number.isFinite(effectiveTime) && refTime < effectiveTime) {
    return {
      enabled: true,
      warrantyDays: cfg.defaultWarrantyDays,
      source: 'pre-effective-baseline',
      effectiveFrom: cfg.effectiveFrom,
    };
  }

  if (!cfg.enabled) {
    return {
      enabled: false,
      warrantyDays: 0,
      source: 'global-disabled',
      effectiveFrom: cfg.effectiveFrom,
    };
  }

  const sNorm = String(serviceName || '').trim().toLowerCase();
  const cNorm = String(categoryName || '').trim().toLowerCase();

  if (sNorm && Array.isArray(cfg.serviceOverrides)) {
    const svcMatch = cfg.serviceOverrides.find(
      o => o && o.service && String(o.service).trim().toLowerCase() === sNorm
    );
    if (svcMatch) {
      return {
        enabled: svcMatch.enabled !== false && Number(svcMatch.warrantyDays) > 0,
        warrantyDays: svcMatch.enabled === false ? 0 : Math.max(0, Math.round(Number(svcMatch.warrantyDays) || 0)),
        source: 'service-override',
        effectiveFrom: cfg.effectiveFrom,
      };
    }
  }

  if (cNorm && Array.isArray(cfg.categoryOverrides)) {
    const catMatch = cfg.categoryOverrides.find(
      o => o && o.category && String(o.category).trim().toLowerCase() === cNorm
    );
    if (catMatch) {
      return {
        enabled: catMatch.enabled !== false && Number(catMatch.warrantyDays) > 0,
        warrantyDays: catMatch.enabled === false ? 0 : Math.max(0, Math.round(Number(catMatch.warrantyDays) || 0)),
        source: 'category-override',
        effectiveFrom: cfg.effectiveFrom,
      };
    }
  }

  const days = Math.max(0, Math.round(Number(cfg.defaultWarrantyDays) || 0));
  return {
    enabled: cfg.enabled && days > 0,
    warrantyDays: days,
    source: 'global-default',
    effectiveFrom: cfg.effectiveFrom,
  };
}

async function updateWarrantyConfig({
  enabled,
  defaultWarrantyDays,
  categoryOverrides,
  serviceOverrides,
  effectiveFrom,
  reason,
  adminId,
  adminName,
}) {
  const existing = await getOrCreateWarrantyConfig();

  const nextEnabled = typeof enabled === 'boolean' ? enabled : Boolean(existing.enabled);
  const parsedDays = Number(defaultWarrantyDays);
  if (!Number.isInteger(parsedDays) || parsedDays < 0 || parsedDays > 365) {
    const err = new Error('Warranty duration must be an integer between 0 and 365 days.');
    err.status = 400;
    throw err;
  }

  const cleanCategoryOverrides = Array.isArray(categoryOverrides)
    ? categoryOverrides
        .filter(o => o && String(o.category || '').trim())
        .map(o => {
          const d = Number(o.warrantyDays);
          if (!Number.isInteger(d) || d < 0 || d > 365) {
            const err = new Error(`Invalid warranty days for category "${o.category}". Must be 0-365.`);
            err.status = 400;
            throw err;
          }
          return {
            category: String(o.category).trim(),
            warrantyDays: d,
            enabled: o.enabled !== false,
          };
        })
    : existing.categoryOverrides || [];

  const cleanServiceOverrides = Array.isArray(serviceOverrides)
    ? serviceOverrides
        .filter(o => o && String(o.service || '').trim())
        .map(o => {
          const d = Number(o.warrantyDays);
          if (!Number.isInteger(d) || d < 0 || d > 365) {
            const err = new Error(`Invalid warranty days for service "${o.service}". Must be 0-365.`);
            err.status = 400;
            throw err;
          }
          return {
            service: String(o.service).trim(),
            warrantyDays: d,
            enabled: o.enabled !== false,
          };
        })
    : existing.serviceOverrides || [];

  const nextEffectiveFrom = effectiveFrom ? new Date(effectiveFrom) : new Date();
  if (Number.isNaN(nextEffectiveFrom.getTime())) {
    const err = new Error('Invalid effectiveFrom date.');
    err.status = 400;
    throw err;
  }

  const auditEntry = {
    changedAt: new Date(),
    changedBy: String(adminId || 'admin'),
    changedByName: String(adminName || 'Admin'),
    previousEnabled: Boolean(existing.enabled),
    newEnabled: nextEnabled,
    previousDefaultDays: Number(existing.defaultWarrantyDays),
    newDefaultDays: parsedDays,
    categoryOverridesCount: cleanCategoryOverrides.length,
    serviceOverridesCount: cleanServiceOverrides.length,
    effectiveFrom: nextEffectiveFrom,
    reason: String(reason || '').trim(),
  };

  const updated = await WarrantyConfig.findOneAndUpdate(
    { configKey: GLOBAL_KEY },
    {
      $set: {
        enabled: nextEnabled,
        defaultWarrantyDays: parsedDays,
        categoryOverrides: cleanCategoryOverrides,
        serviceOverrides: cleanServiceOverrides,
        effectiveFrom: nextEffectiveFrom,
        updatedBy: String(adminId || 'admin'),
        updatedByName: String(adminName || 'Admin'),
      },
      $push: {
        auditHistory: {
          $each: [auditEntry],
          $position: 0,
          $slice: 100,
        },
      },
    },
    { upsert: true, returnDocument: 'after' }
  ).lean();

  return updated;
}

module.exports = {
  getOrCreateWarrantyConfig,
  resolveApplicableWarrantyPolicy,
  updateWarrantyConfig,
};
