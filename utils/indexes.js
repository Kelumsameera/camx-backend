import mongoose from "mongoose";
import "../models/index.js";

const NAMESPACE_NOT_FOUND = 26;

// Read-only: which indexes the code declares that the database does not have.
export async function pendingIndexes() {
  const pending = [];
  for (const model of Object.values(mongoose.models)) {
    let existing = [];
    try { existing = await model.collection.listIndexes().toArray(); } catch (error) { if (error.code !== NAMESPACE_NOT_FOUND) throw error; }
    const keys = new Set(existing.map((index) => JSON.stringify(index.key)));
    for (const [key, options] of model.schema.indexes()) {
      if (!keys.has(JSON.stringify(key))) pending.push({ model, collection: model.collection.name, key, options: Object.fromEntries(Object.entries(options).filter(([name]) => name !== "background")) });
    }
  }
  return pending;
}

// Read-only: groups that would make a unique index fail to build.
export async function duplicatesFor({ model, key, options }) {
  if (!options.unique) return [];
  const fields = Object.keys(key);
  const match = { ...(options.partialFilterExpression || {}) };
  if (options.sparse) match.$or = fields.map((field) => ({ [field]: { $exists: true } }));
  return model.collection.aggregate([{ $match: match }, { $group: { _id: Object.fromEntries(fields.map((field, index) => [`k${index}`, `$${field}`])), count: { $sum: 1 } } }, { $match: { count: { $gt: 1 } } }, { $limit: 5 }]).toArray();
}
