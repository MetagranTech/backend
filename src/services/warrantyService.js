const WarrantyConfig = require('../models/WarrantyConfig');
const Booking = require('../models/Booking');
const ServiceGuarantee = require('../models/ServiceGuarantee');
const HomeServiceRecord = require('../models/HomeServiceRecord');

const GLOBAL_KEY = 'GLOBAL_WARRANTY';
const MS_PER_DAY = 24 * 60 * 60 * 1000;

function computeGuaranteeExpiry(startAt, periodDays) {
  const start = new Date(startAt || Date.now());
  const days = Math.max(0, Math.round(Number(periodDays) || 0));
  return new Date(start.getTime() + days * MS_PER_DAY);
}

function isWithinGuaranteePeriod(expiresAt, now = new Date()) {
  if (!expiresAt) return false;
  const expMs = new Date(expiresAt).getTime();
  const nowMs = new Date(now).getTime();
  return Number.isFinite(expMs) && Number.isFinite(nowMs) && nowMs <= expMs;
}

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
 * Resolves the applicable warranty policy for a new booking at creation time.
 * Service-specific overrides take precedence over category overrides and global default.
 * Never mutates or recalculates historical bookings.
 */
function resolvePolicyFromConfig(cfg, serviceName = '', categoryName = '') {
  const policyVersion = Number(cfg?.policyVersion || 1);

  if (!cfg || !cfg.enabled) {
    return {
      enabled: false,
      warrantyDays: 0,
      source: 'global-disabled',
      guaranteeSource: 'GLOBAL',
      policyVersion,
      effectiveFrom: cfg?.effectiveFrom || null,
    };
  }

  const sNorm = String(serviceName || '').trim().toLowerCase();
  const cNorm = String(categoryName || '').trim().toLowerCase();

  if (sNorm && Array.isArray(cfg.serviceOverrides)) {
    const svcMatch = cfg.serviceOverrides.find(
      o => o && o.service && String(o.service).trim().toLowerCase() === sNorm
    );
    if (svcMatch) {
      const days = svcMatch.enabled === false ? 0 : Math.max(0, Math.round(Number(svcMatch.warrantyDays) || 0));
      return {
        enabled: svcMatch.enabled !== false && days > 0,
        warrantyDays: days,
        source: 'service-override',
        guaranteeSource: 'SERVICE',
        policyVersion,
        effectiveFrom: cfg.effectiveFrom,
      };
    }
  }

  if (cNorm && Array.isArray(cfg.categoryOverrides)) {
    const catMatch = cfg.categoryOverrides.find(
      o => o && o.category && String(o.category).trim().toLowerCase() === cNorm
    );
    if (catMatch) {
      const days = catMatch.enabled === false ? 0 : Math.max(0, Math.round(Number(catMatch.warrantyDays) || 0));
      return {
        enabled: catMatch.enabled !== false && days > 0,
        warrantyDays: days,
        source: 'category-override',
        guaranteeSource: 'CATEGORY',
        policyVersion,
        effectiveFrom: cfg.effectiveFrom,
      };
    }
  }

  const days = Math.max(0, Math.round(Number(cfg.defaultWarrantyDays) || 0));
  return {
    enabled: cfg.enabled && days > 0,
    warrantyDays: days,
    source: 'global-default',
    guaranteeSource: 'GLOBAL',
    policyVersion,
    effectiveFrom: cfg.effectiveFrom,
  };
}

async function resolveApplicableWarrantyPolicy(serviceName = '', categoryName = '') {
  const cfg = await getOrCreateWarrantyConfig();
  return resolvePolicyFromConfig(cfg, serviceName, categoryName);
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

  const nextVersion = Number(existing.policyVersion || 1) + 1;

  const auditEntry = {
    changedAt: new Date(),
    changedBy: String(adminId || 'admin'),
    changedByName: String(adminName || 'Admin'),
    previousEnabled: Boolean(existing.enabled),
    newEnabled: nextEnabled,
    previousDefaultDays: Number(existing.defaultWarrantyDays),
    newDefaultDays: parsedDays,
    previousServiceOverrides: existing.serviceOverrides || [],
    newServiceOverrides: cleanServiceOverrides,
    previousCategoryOverrides: existing.categoryOverrides || [],
    newCategoryOverrides: cleanCategoryOverrides,
    categoryOverridesCount: cleanCategoryOverrides.length,
    serviceOverridesCount: cleanServiceOverrides.length,
    policyVersion: nextVersion,
    effectiveFrom: nextEffectiveFrom,
    reason: String(reason || '').trim(),
  };

  const updated = await WarrantyConfig.findOneAndUpdate(
    { configKey: GLOBAL_KEY },
    {
      $set: {
        enabled: nextEnabled,
        defaultWarrantyDays: parsedDays,
        policyVersion: nextVersion,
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

/**
 * Authorized Admin manual override for ONE specific existing booking.
 * Never mutates other bookings; preserves immutable override audit history.
 */
async function overrideBookingGuarantee({
  bookingId,
  newGuaranteePeriodDays,
  reason,
  adminId,
  adminName = 'Admin',
}) {
  const days = Number(newGuaranteePeriodDays);
  if (!Number.isInteger(days) || days < 0 || days > 365) {
    const err = new Error('Guarantee period must be an integer between 0 and 365 days.');
    err.status = 400;
    throw err;
  }
  const cleanReason = String(reason || '').trim();
  if (cleanReason.length < 4) {
    const err = new Error('A mandatory reason (at least 4 characters) is required for booking guarantee override.');
    err.status = 400;
    throw err;
  }
  if (!adminId) {
    const err = new Error('Admin identity is required.');
    err.status = 403;
    throw err;
  }

  const bid = String(bookingId || '').trim();
  const orQuery = [{ customId: bid }];
  if (/^[0-9a-fA-F]{24}$/.test(bid)) orQuery.push({ _id: bid });
  const booking = await Booking.findOne({ $or: orQuery });
  if (!booking) {
    const err = new Error('Booking not found.');
    err.status = 404;
    throw err;
  }

  const previousDays =
    typeof booking.guaranteePeriodDays === 'number'
      ? booking.guaranteePeriodDays
      : (typeof booking.warrantyDays === 'number' ? booking.warrantyDays : null);
  const previousExpiresAt = booking.guaranteeExpiresAt || booking.warrantyEndDate || null;
  const previousSource = booking.guaranteeSource || null;

  const isCompleted = ['Completed', 'COMPLETED', 'Finished', 'Settled'].includes(booking.status);
  const startAt =
    booking.guaranteeStartAt ||
    (isCompleted ? (booking.finishedAt || booking.updatedAt || booking.createdAt) : null);
  const newExpiresAt = startAt ? computeGuaranteeExpiry(startAt, days) : null;

  const overrideEntry = {
    previousDays,
    newDays: days,
    previousExpiresAt,
    newExpiresAt,
    previousSource,
    adminId: String(adminId),
    adminName: String(adminName || 'Admin'),
    reason: cleanReason,
    changedAt: new Date(),
  };

  booking.guaranteePeriodDays = days;
  booking.warrantyDays = days;
  booking.warrantyEnabled = days > 0;
  booking.guaranteeSource = 'MANUAL_OVERRIDE';
  booking.guaranteeReviewRequired = false;
  if (startAt && !booking.guaranteeStartAt) {
    booking.guaranteeStartAt = new Date(startAt);
  }
  booking.guaranteeExpiresAt = newExpiresAt;
  booking.warrantyEndDate = newExpiresAt;
  if (!Array.isArray(booking.guaranteeOverrideHistory)) {
    booking.guaranteeOverrideHistory = [];
  }
  booking.guaranteeOverrideHistory.push(overrideEntry);
  await booking.save();

  const canonicalBookingId = booking.customId || booking._id.toString();
  const existingGuarantee = await ServiceGuarantee.findOne({
    $or: [{ originalBookingId: canonicalBookingId }, { originalBooking: booking._id }],
  });
  if (existingGuarantee) {
    existingGuarantee.warrantyDays = days;
    if (newExpiresAt) {
      existingGuarantee.endDate = newExpiresAt;
      if (['ACTIVE', 'EXPIRED'].includes(existingGuarantee.status)) {
        existingGuarantee.status = days > 0 && isWithinGuaranteePeriod(newExpiresAt) ? 'ACTIVE' : 'EXPIRED';
      }
    }
    await existingGuarantee.save();
  }

  await HomeServiceRecord.updateOne(
    { bookingId: canonicalBookingId },
    {
      $set: {
        ...(newExpiresAt ? { 'guarantee.endDate': newExpiresAt } : {}),
        ...(existingGuarantee ? { 'guarantee.status': existingGuarantee.status } : {}),
      },
    }
  ).catch(() => {});

  return {
    booking: booking.toObject(),
    overrideEntry,
  };
}

module.exports = {
  getOrCreateWarrantyConfig,
  resolvePolicyFromConfig,
  resolveApplicableWarrantyPolicy,
  updateWarrantyConfig,
  overrideBookingGuarantee,
  computeGuaranteeExpiry,
  isWithinGuaranteePeriod,
};
