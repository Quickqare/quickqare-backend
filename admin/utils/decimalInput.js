// Reject coercions such as Number(""), Number(null) and Number(false).
// Only an explicit zero is valid when a field allows zero.
function decimalInput(value, digits = 2) {
  if (typeof value !== "string" && typeof value !== "number") return NaN;
  const text = String(value).trim();
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(text)) return NaN;
  const fraction = text.split(".")[1] || "";
  const n = Number(text);
  return fraction.length <= digits && Number.isSafeInteger(Math.round(n * 10 ** digits)) ? n : NaN;
}

module.exports = { decimalInput };
