const ADMIN_ROLES = Object.freeze({
  SUPER_ADMIN: "SuperAdmin",
  OPS_ADMIN: "OpsAdmin",
  FINANCE_ADMIN: "FinanceAdmin",
  SUPPORT_ADMIN: "SupportAdmin",
});

const PERMISSIONS = Object.freeze({
  DASHBOARD_READ: "dashboard.read",
  CUSTOMERS_MANAGE: "customers.manage",
  PARTNERS_APPROVE: "partners.approve",
  BOOKINGS_ASSIGN: "bookings.assign",
  PAYMENTS_REFUND: "payments.refund",
  PAYMENTS_PAYOUT: "payments.payout",
  DISPUTES_RESOLVE: "disputes.resolve",
  COUPONS_MANAGE: "coupons.manage",
  ANALYTICS_READ: "analytics.read",
  ROLES_READ: "roles.read",
  ZONES_MANAGE: "zones.manage",
  SETTINGS_MANAGE: "settings.manage",
  AUDIT_READ: "audit.read",
  COMPLAINTS_VIEW: "complaints.view",
  COMPLAINTS_UPDATE: "complaints.update",
  SERVICES_MANAGE: "services.manage",
  // Destructive, SuperAdmin-only: wipes all transactional data. Granted solely
  // via SUPER_ADMIN's Object.values(PERMISSIONS) below — never added to any
  // other role's list, so OpsAdmin/FinanceAdmin/SupportAdmin can't invoke it.
  SYSTEM_RESET: "system.reset",
  // SuperAdmin-only for the same reason: adding admins, changing roles and
  // resetting passwords decides who holds every other permission.
  ADMINS_MANAGE: "admins.manage",
  // Reading the admin activity log: every admin's actions with their request
  // bodies, plus sign-in attempts and IPs. SuperAdmin only. (audit.read is the
  // GST report — a different "audit".)
  ACTIVITY_READ: "activity.read",
  // SuperAdmin only: adding customer credits is giving away money.
  WALLET_ADJUST: "wallet.adjust",
});

const ROLE_PERMISSIONS = Object.freeze({
  [ADMIN_ROLES.SUPER_ADMIN]: Object.values(PERMISSIONS),
  [ADMIN_ROLES.OPS_ADMIN]: [
    PERMISSIONS.DASHBOARD_READ,
    PERMISSIONS.CUSTOMERS_MANAGE,
    PERMISSIONS.PARTNERS_APPROVE,
    PERMISSIONS.BOOKINGS_ASSIGN,
    PERMISSIONS.DISPUTES_RESOLVE,
    PERMISSIONS.ZONES_MANAGE,
    PERMISSIONS.ANALYTICS_READ,
    PERMISSIONS.ROLES_READ,
    PERMISSIONS.AUDIT_READ,
    PERMISSIONS.COMPLAINTS_VIEW,
    PERMISSIONS.COMPLAINTS_UPDATE,
  ],
  [ADMIN_ROLES.FINANCE_ADMIN]: [
    PERMISSIONS.DASHBOARD_READ,
    PERMISSIONS.PAYMENTS_REFUND,
    PERMISSIONS.PAYMENTS_PAYOUT,
    PERMISSIONS.ANALYTICS_READ,
    PERMISSIONS.ROLES_READ,
    PERMISSIONS.AUDIT_READ,
  ],
  [ADMIN_ROLES.SUPPORT_ADMIN]: [
    PERMISSIONS.DASHBOARD_READ,
    PERMISSIONS.CUSTOMERS_MANAGE,
    PERMISSIONS.DISPUTES_RESOLVE,
    PERMISSIONS.ROLES_READ,
    PERMISSIONS.AUDIT_READ,
    PERMISSIONS.COMPLAINTS_VIEW,
    PERMISSIONS.COMPLAINTS_UPDATE,
  ],
});

const getPermissionsForRole = (role) => ROLE_PERMISSIONS[role] || [];

module.exports = {
  ADMIN_ROLES,
  PERMISSIONS,
  ROLE_PERMISSIONS,
  getPermissionsForRole,
};
