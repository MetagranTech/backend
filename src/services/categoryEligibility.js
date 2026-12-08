function normalizeToken(val) {
  return String(val || '').trim().toLowerCase();
}

const WILDCARD_TOKENS = new Set(['all', 'general', 'home service', '*']);

function resolveBookingTargets(booking, serviceCatalog = []) {
  const targets = new Set();
  if (!booking) return targets;

  const rawService = booking.service ? String(booking.service).trim() : '';
  const rawCategory = booking.category ? String(booking.category).trim() : '';
  const rawServiceId = booking.serviceId ? String(booking.serviceId).trim() : '';
  const rawCategoryId = booking.categoryId ? String(booking.categoryId).trim() : '';

  if (rawService) targets.add(normalizeToken(rawService));
  if (rawCategory) targets.add(normalizeToken(rawCategory));
  if (rawServiceId) targets.add(normalizeToken(rawServiceId));
  if (rawCategoryId) targets.add(normalizeToken(rawCategoryId));

  if (Array.isArray(serviceCatalog) && serviceCatalog.length > 0) {
    const matched = serviceCatalog.find((s) => {
      if (!s) return false;
      const sName = normalizeToken(s.name);
      const sId = normalizeToken(s.customId || s._id);
      return (
        (rawService && sName === normalizeToken(rawService)) ||
        (rawServiceId && sId === normalizeToken(rawServiceId))
      );
    });
    if (matched) {
      if (matched.name) targets.add(normalizeToken(matched.name));
      if (matched.customId) targets.add(normalizeToken(matched.customId));
      if (matched._id) targets.add(normalizeToken(matched._id));
      if (matched.category) targets.add(normalizeToken(matched.category));
    }
  }

  return targets;
}

function getWorkerApprovedQualifications(worker) {
  const approvedTokens = new Set();
  let hasExplicitConfig = false;

  if (!worker) {
    return { approvedTokens, hasExplicitConfig };
  }

  if (Array.isArray(worker.categorySkills) && worker.categorySkills.length > 0) {
    hasExplicitConfig = true;
    for (const skill of worker.categorySkills) {
      if (!skill || skill.approved !== true || skill.active === false) continue;
      if (skill.categoryName && !WILDCARD_TOKENS.has(normalizeToken(skill.categoryName))) {
        approvedTokens.add(normalizeToken(skill.categoryName));
      }
      if (skill.categoryId && !WILDCARD_TOKENS.has(normalizeToken(skill.categoryId))) {
        approvedTokens.add(normalizeToken(skill.categoryId));
      }
      if (Array.isArray(skill.services)) {
        for (const srv of skill.services) {
          const n = normalizeToken(srv);
          if (n && !WILDCARD_TOKENS.has(n)) approvedTokens.add(n);
        }
      }
    }
  }

  if (Array.isArray(worker.approvedCategories) && worker.approvedCategories.length > 0) {
    hasExplicitConfig = true;
    for (const cat of worker.approvedCategories) {
      const n = normalizeToken(cat);
      if (n && !WILDCARD_TOKENS.has(n)) approvedTokens.add(n);
    }
  }

  if (Array.isArray(worker.approvedServices) && worker.approvedServices.length > 0) {
    hasExplicitConfig = true;
    for (const srv of worker.approvedServices) {
      const n = normalizeToken(srv);
      if (n && !WILDCARD_TOKENS.has(n)) approvedTokens.add(n);
    }
  }

  // Backward compatibility only when explicit approval/categorySkills have not been configured
  // and no pendingServices are awaiting review. Never falls back to wildcards or empty arrays.
  const hasPending = Array.isArray(worker.pendingServices) && worker.pendingServices.length > 0;
  if (!worker.skillsManaged && !hasExplicitConfig && !hasPending && Array.isArray(worker.services) && worker.services.length > 0) {
    for (const srv of worker.services) {
      const n = normalizeToken(srv);
      if (n && !WILDCARD_TOKENS.has(n)) approvedTokens.add(n);
    }
  }

  return { approvedTokens, hasExplicitConfig };
}

function isWorkerEligibleForBookingCategory(worker, booking, serviceCatalog = []) {
  if (!worker || !booking) return false;
  if (!['worker', 'partner'].includes(worker.role)) return false;
  if (worker.status !== 'active') return false;

  const { approvedTokens } = getWorkerApprovedQualifications(worker);
  if (approvedTokens.size === 0) return false;

  const bookingTargets = resolveBookingTargets(booking, serviceCatalog);
  if (bookingTargets.size === 0) return false;

  for (const token of bookingTargets) {
    if (approvedTokens.has(token)) return true;
  }

  return false;
}

module.exports = {
  normalizeToken,
  resolveBookingTargets,
  getWorkerApprovedQualifications,
  isWorkerEligibleForBookingCategory,
};
