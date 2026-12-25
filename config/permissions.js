// What each staff role may do. Admins may do everything; customers have no permissions.
export const ROLE_PERMISSIONS = {
  admin: ["*"],
  manager: ["catalogue.read", "catalogue", "orders.read", "orders", "payments", "refunds.request", "inventory", "inventory.approve", "purchasing", "pos", "pos.manage", "customers.read", "reviews", "content", "marketing", "reports", "support", "emails"],
  cashier: ["catalogue.read", "pos"],
  support: ["catalogue.read", "orders.read", "customers.read", "reviews", "support", "refunds.request"],
};
export const STAFF_ROLES = Object.keys(ROLE_PERMISSIONS);
export const ROLES = ["customer", "user", ...STAFF_ROLES]; // "user" predates "customer" and means the same.

export const isStaffRole = (role) => STAFF_ROLES.includes(role);
export const permissionsOf = (role) => (Object.hasOwn(ROLE_PERMISSIONS, role) ? ROLE_PERMISSIONS[role] : []);
export const roleAllows = (role, permission) => { const granted = permissionsOf(role); return granted.includes("*") || granted.includes(permission); };
