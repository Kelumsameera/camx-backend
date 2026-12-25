import SerialNumber from "../models/SerialNumber.js";
import { fail } from "./http.js";

export function readSerials(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 1000 || value.some((serial) => typeof serial !== "string" || !/^[\w\-./ ]{1,80}$/.test(serial.trim()))) throw fail(400, "Serial numbers may use letters, numbers, dashes, dots and slashes.");
  const list = value.map((serial) => serial.trim().toUpperCase());
  if (new Set(list).size !== list.length) throw fail(400, "A serial number is repeated.");
  return list;
}
export function monthsLater(date, months) {
  const result = new Date(date);
  const day = result.getUTCDate();
  result.setUTCMonth(result.getUTCMonth() + months);
  if (result.getUTCDate() !== day) result.setUTCDate(0); // 31 January plus one month is the last day of February.
  return result;
}
export async function addSerials({ serials, product, variantSku = "", receipt = "", session, actorEmail }) {
  if (!serials.length) return;
  const known = await SerialNumber.findOne({ productId: product.productId, serial: { $in: serials } }).session(session);
  if (known) throw fail(409, `Serial number ${known.serial} is already registered.`);
  await SerialNumber.insertMany(serials.map((serial) => ({ serial, productId: product.productId, variantSku, productName: product.name, receipt, history: [{ status: "in_stock", reference: receipt, actorEmail }] })), { session });
}
// Marks units as sold. A unit that was in the shop before serials were recorded is registered now; one already sold is refused.
export async function sellSerials({ serials, item, orderId, session, actorEmail }) {
  const soldAt = new Date();
  const sale = { status: "sold", orderId, soldAt, warrantyUntil: item.warrantyMonths ? monthsLater(soldAt, item.warrantyMonths) : null };
  const history = { status: "sold", reference: orderId, actorEmail, at: soldAt };
  for (const serial of serials) {
    const unit = await SerialNumber.findOne({ productId: item.productId, serial }).session(session);
    if (unit && (unit.status !== "in_stock" || (unit.variantSku || "") !== (item.variantSku || ""))) throw fail(409, `Serial number ${serial} is not in stock for ${item.name}.`);
    if (unit) { unit.set(sale); unit.history.push(history); await unit.save({ session }); }
    else await SerialNumber.create([{ serial, productId: item.productId, variantSku: item.variantSku || "", productName: item.name, ...sale, history: [history] }], { session });
  }
}
export const returnSerials = (order, item, session, actorEmail) => SerialNumber.updateMany(
  { orderId: order.orderId, productId: item.productId, variantSku: item.variantSku || "", status: "sold" },
  { $set: { status: "in_stock", orderId: null, soldAt: null, warrantyUntil: null }, $push: { history: { status: "in_stock", reference: order.orderId, actorEmail, at: new Date() } } }, { session });
export const setSerialStatus = (productId, serials, status, reference, actorEmail, session) => SerialNumber.updateMany({ productId, serial: { $in: serials }, status: "in_stock" }, { $set: { status }, $push: { history: { status, reference, actorEmail, at: new Date() } } }, { session });
