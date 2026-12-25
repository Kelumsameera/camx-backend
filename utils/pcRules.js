// Checks a set of PC parts against each other. It only compares specifications staff entered on the products. When
// one is missing the answer is "unknown", never a guess.
export const SLOTS = {
  cpu: { label: "Processor", needs: ["Socket", "Memory type", "TDP (W)"], required: true },
  motherboard: { label: "Motherboard", needs: ["Socket", "Form factor", "Memory type", "Memory slots", "Max memory (GB)", "M.2 slots"], required: true },
  memory: { label: "Memory", needs: ["Memory type", "Modules", "Capacity (GB)"], required: true, many: 4 },
  graphics: { label: "Graphics card", needs: ["Length (mm)", "Power (W)", "Recommended PSU (W)"] },
  storage: { label: "Storage", needs: ["Interface"], required: true, many: 6 },
  psu: { label: "Power supply", needs: ["Wattage"], required: true },
  case: { label: "Case", needs: ["Supported form factors", "Max graphics length (mm)", "Max cooler height (mm)"], required: true },
  cooler: { label: "Cooler", needs: ["Supported sockets", "Height (mm)"] },
};

const key = (value) => String(value).toLowerCase().replace(/[^a-z0-9.]/g, "");
export const specOf = (product, name) => product?.attributes?.find((row) => key(row.name) === key(name))?.value?.trim() || "";
const number = (product, name) => { const found = /^\D{0,3}(\d+(?:\.\d+)?)/.exec(specOf(product, name).replace(/,/g, "")); return found ? Number(found[1]) : null; };
const list = (product, name) => specOf(product, name).split(/[,;/]| and /i).map(key).filter(Boolean);
export const missingSpecs = (slot, product) => SLOTS[slot].needs.filter((name) => !specOf(product, name));

// `parts` is { cpu: [{ product, quantity }], ... }. Every answer names the products and the values it compared.
export function checkBuild(parts) {
  const one = (slot) => parts[slot]?.[0]?.product;
  const [cpu, board, card, psu, box, cooler] = ["cpu", "motherboard", "graphics", "psu", "case", "cooler"].map(one);
  const results = [];
  const say = (id, status, message) => results.push({ id, status, message });
  const compare = (id, title, needed, test) => {
    const absent = needed.filter(([, , value]) => value === null || value === "" || (Array.isArray(value) && !value.length));
    if (absent.length) return say(id, "unknown", `${title}: ${absent.map(([product, name]) => `${product.name} has no “${name}” recorded`).join("; ")}.`);
    const [good, message] = test(...needed.map(([, , value]) => value));
    return say(id, good ? "ok" : "problem", message);
  };
  const text = (product, name) => [product, name, specOf(product, name)];
  const amount = (product, name) => [product, name, number(product, name)];
  const many = (product, name) => [product, name, list(product, name)];

  if (cpu && board) compare("socket", "Processor and motherboard", [text(cpu, "Socket"), text(board, "Socket")], (a, b) => [key(a) === key(b), key(a) === key(b) ? `The processor fits the motherboard (${a}).` : `The processor needs socket ${a}, but the motherboard has ${b}.`]);
  for (const [index, { product: memory }] of (parts.memory || []).entries()) {
    if (board) compare(`memory-type-${index}`, "Memory type", [many(memory, "Memory type"), many(board, "Memory type")], (a, b) => { const fits = a.some((type) => b.includes(type)); return [fits, fits ? `${memory.name} works in the motherboard (${specOf(memory, "Memory type")}).` : `${memory.name} is ${specOf(memory, "Memory type")}, but the motherboard takes ${specOf(board, "Memory type")}.`]; });
    if (cpu) compare(`memory-cpu-${index}`, "Memory and processor", [many(memory, "Memory type"), many(cpu, "Memory type")], (a, b) => { const fits = a.some((type) => b.includes(type)); return [fits, fits ? `${memory.name} works with the processor (${specOf(memory, "Memory type")}).` : `${memory.name} is ${specOf(memory, "Memory type")}, but the processor supports ${specOf(cpu, "Memory type")}.`]; });
  }
  if (board && parts.memory?.length) {
    const total = (name) => parts.memory.reduce((sum, { product, quantity }) => { const each = number(product, name); return sum === null || each === null ? null : sum + each * quantity; }, 0);
    const lacking = (name) => parts.memory.find(({ product }) => number(product, name) === null)?.product || parts.memory[0].product;
    compare("memory-slots", "Memory slots", [[lacking("Modules"), "Modules", total("Modules")], amount(board, "Memory slots")], (used, slots) => [used <= slots, `${used} memory module${used === 1 ? "" : "s"} for ${slots} slot${slots === 1 ? "" : "s"}.`]);
    compare("memory-size", "Memory size", [[lacking("Capacity (GB)"), "Capacity (GB)", total("Capacity (GB)")], amount(board, "Max memory (GB)")], (size, max) => [size <= max, `${size} GB of memory; the motherboard takes up to ${max} GB.`]);
  }
  const drives = parts.storage || [];
  const unnamed = drives.find(({ product }) => !specOf(product, "Interface"))?.product;
  if (board && drives.length) {
    if (unnamed) say("m2", "unknown", `Storage: ${unnamed.name} has no “Interface” recorded.`);
    else {
      const wanted = drives.filter(({ product }) => /m\.?2|nvme/i.test(specOf(product, "Interface"))).reduce((sum, { quantity }) => sum + quantity, 0);
      if (wanted) compare("m2", "M.2 slots", [amount(board, "M.2 slots")], (slots) => [wanted <= slots, `${wanted} M.2 drive${wanted === 1 ? "" : "s"} for ${slots} slot${slots === 1 ? "" : "s"}.`]);
    }
  }
  if (board && box) compare("form-factor", "Case and motherboard", [text(board, "Form factor"), many(box, "Supported form factors")], (size, sizes) => [sizes.includes(key(size)), sizes.includes(key(size)) ? `The case takes ${size} motherboards.` : `The motherboard is ${size}, but the case takes ${specOf(box, "Supported form factors")}.`]);
  if (card && box) compare("card-length", "Case and graphics card", [amount(card, "Length (mm)"), amount(box, "Max graphics length (mm)")], (length, max) => [length <= max, `The graphics card is ${length} mm long; the case has room for ${max} mm.`]);
  if (cooler && cpu) compare("cooler-socket", "Cooler and processor", [text(cpu, "Socket"), many(cooler, "Supported sockets")], (socket, sockets) => [sockets.includes(key(socket)), sockets.includes(key(socket)) ? `The cooler fits socket ${socket}.` : `The cooler does not list socket ${socket}.`]);
  if (cooler && box) compare("cooler-height", "Case and cooler", [amount(cooler, "Height (mm)"), amount(box, "Max cooler height (mm)")], (height, max) => [height <= max, `The cooler is ${height} mm high; the case has room for ${max} mm.`]);
  if (psu && cpu) {
    if (card && number(card, "Recommended PSU (W)") !== null) compare("power", "Power supply", [amount(psu, "Wattage"), amount(card, "Recommended PSU (W)")], (watts, wanted) => [watts >= wanted, `The power supply gives ${watts} W; the graphics card's maker recommends ${wanted} W.`]);
    else compare("power", "Power supply", [amount(psu, "Wattage"), amount(cpu, "TDP (W)"), ...(card ? [amount(card, "Power (W)")] : [])], (watts, tdp, extra = 0) => [watts > tdp + extra, `The power supply gives ${watts} W; the processor${card ? " and graphics card are" : " is"} rated at ${tdp + extra} W. Leave room for the other parts.`]);
  }
  return results;
}
