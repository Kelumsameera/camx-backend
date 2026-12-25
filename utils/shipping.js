import Setting from "../models/Setting.js";

// Rates saved by an admin win over the SHIPPING_* environment variables.
export async function shippingConfig() {
  const setting = await Setting.findOne({ key: "store" }).select("shipping").lean();
  if (setting?.shipping?.flatRate === undefined || setting.shipping.flatRate === null) return null;
  return setting.shipping;
}
