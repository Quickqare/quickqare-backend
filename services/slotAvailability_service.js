const { getAvailableSlotsForRequest } = require("./scheduling_service");
const Service = require("../models/service.model");

// Each service costs a full slot search, and the endpoint is public.
const MAX_SERVICES_TO_EXPLAIN = 10;

/*
=====================================================
SLOT AVAILABILITY SERVICE
Thin wrapper around the scheduling engine.
Passes all cart context (including AC category)
so the slot engine can apply the correct capacity
buffer, duration cap, and skill-tier filter.
=====================================================
*/
async function getAvailableSlots(
  date,
  serviceId,
  serviceCategory,
  options = {}
) {
  return getAvailableSlotsForRequest({
    date,
    serviceId,
    serviceCategory,
    services: Array.isArray(options.services) ? options.services : [],
    pincode: options.pincode || "",
    location: options.location || null,
  });
}

/**
 * Why a multi-service cart got no slots, so the customer can fix it:
 *  - unavailableServices: these have no slot even on their own that day, and
 *    the rest of the cart does once they're removed;
 *  - cannotCombine: each has slots on its own, just not in one visit.
 * Returns {} when neither is true (e.g. nothing at all is available).
 */
async function explainNoSlots(date, options = {}) {
  const services = Array.isArray(options.services) ? options.services : [];
  const ids = [...new Set(services.map((s) => String(s?.serviceId || "")))].filter(
    (id) => /^[a-f\d]{24}$/i.test(id)
  );
  if (ids.length < 2 || ids.length > MAX_SERVICES_TO_EXPLAIN) return {};

  // No serviceCategory: it describes the whole cart, and would make e.g. a
  // detan-only search look like an AC one.
  const hasSlots = async (lines) =>
    (await getAvailableSlots(date, null, null, { ...options, services: lines })).length > 0;

  const unavailableIds = [];
  for (const id of ids) {
    if (!(await hasSlots(services.filter((s) => String(s?.serviceId) === id)))) {
      unavailableIds.push(id);
    }
  }

  if (!unavailableIds.length) return { cannotCombine: true };
  const rest = services.filter((s) => !unavailableIds.includes(String(s?.serviceId)));
  if (!rest.length || !(await hasSlots(rest))) return {};

  const rows = await Service.find({ _id: { $in: unavailableIds } }).select("name").lean();
  const names = new Map(rows.map((r) => [String(r._id), r.name]));
  return {
    unavailableServices: unavailableIds.map((serviceId) => ({
      serviceId,
      name: names.get(serviceId) || "This service",
    })),
  };
}

module.exports = {
  getAvailableSlots,
  explainNoSlots,
};
