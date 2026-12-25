export function getBankAccount() {
  const account = {
    bankName: process.env.BANK_NAME?.trim(),
    accountName: process.env.BANK_ACCOUNT_NAME?.trim(),
    accountNumber: process.env.BANK_ACCOUNT_NUMBER?.trim(),
    branch: process.env.BANK_BRANCH?.trim(),
  };
  return Object.values(account).every(Boolean) && !/^0[\s0]*$/.test(account.accountNumber) ? account : null;
}

export function parseTransferDetails(details) {
  if (!details || typeof details !== "object" || Array.isArray(details)) return null;
  const { transferReference, transferDate, transferredAmount, proofName } = details;
  if (typeof transferReference !== "string" || !/^[A-Za-z0-9][A-Za-z0-9 /_-]{2,79}$/.test(transferReference.trim())) return null;
  if (typeof transferDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(transferDate)) return null;
  const date = new Date(`${transferDate}T00:00:00Z`);
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Colombo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== transferDate || transferDate > today) return null;
  if (typeof transferredAmount !== "number" || !Number.isFinite(transferredAmount) || transferredAmount <= 0 || !Number.isSafeInteger(Math.round(transferredAmount * 100)) || Math.abs(transferredAmount * 100 - Math.round(transferredAmount * 100)) > 0.00001) return null;
  if (proofName != null && (typeof proofName !== "string" || proofName.length > 200)) return null;
  return {
    transferReference: transferReference.trim().toUpperCase().replace(/\s+/g, " "),
    transferDate,
    transferredAmount,
    proofName: proofName?.trim() || null,
    verificationStatus: "Pending",
  };
}
