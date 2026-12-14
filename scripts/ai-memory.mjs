// What the AI remembers between runs: the notes admin writes for it (AI
// matches → Notes for the AI, saved in meta/aiMemory) and admin's recent
// corrections (the corrections collection, written by the website whenever
// admin changes what the reader read or what the matcher matched). Both go
// into the prompts, so a mistake corrected once isn't made again.
//
// corrections docs:
//   { type: 'reading', at, vendor, text, partNumber, before, after }
//     before / after: { part, kind, truck, qty, price } — before null: the
//     reader missed the line; after null: the line wasn't on the receipt
//   { type: 'match', at, itemText, partNumber, vendor, itemDate, ai, admin }
//     ai: { repair, truck, date, confidence } or null (the AI found nothing)
//     admin: { repair, truck, date } | { truck } | { shop: true } | { shelf: true }

const MAX_EXAMPLES = 30;

const quote = (s) => `"${String(s ?? '').replace(/\s+/g, ' ').trim()}"`;
const money = (n) => (n == null ? null : `$${Number(n).toFixed(2)}`);

function placeText(x, partName) {
  if (!x) return null;
  if (x.part) return `stock part ${partName(x.part)}`;
  return [x.kind ?? 'part', x.truck ? `for ${x.truck}` : null, x.qty != null ? `qty ${x.qty}` : null, money(x.price)].filter(Boolean).join(', ');
}

function readingLine(c, partName) {
  const what = `${quote(c.text)}${c.partNumber ? ` (${c.partNumber})` : ''}${c.vendor ? ` at ${c.vendor}` : ''}`;
  if (!c.before) return `${what}: you missed this line; it was ${placeText(c.after, partName)}.`;
  if (!c.after) return `${what}: you read this line, but it isn't an item on the receipt.`;
  return `${what}: you said ${placeText(c.before, partName)}; it was ${placeText(c.after, partName)}.`;
}

function matchPlace(x) {
  if (!x) return 'no repair';
  if (x.shop) return 'shop supplies (not a repair part)';
  if (x.shelf) return 'still on the shelf (not used yet)';
  if (x.repair) return `the repair ${quote(x.repair)} on ${x.truck}${x.date ? ` (${x.date})` : ''}`;
  return `${x.truck}, with no repair recorded`;
}

function matchLine(c) {
  const what = `${quote(c.itemText)}${c.partNumber ? ` (${c.partNumber})` : ''} bought ${c.itemDate ?? '?'}${c.vendor ? ` at ${c.vendor}` : ''}`;
  return `${what}: you said ${matchPlace(c.ai)}; it was ${matchPlace(c.admin)}.`;
}

const newestFirst = (a, b) => String(b.at ?? '').localeCompare(String(a.at ?? ''));

/**
 * The memory section for one prompt.
 * @param type 'reading' | 'match'
 * @param memory meta/aiMemory doc ({ notes })
 * @param corrections corrections docs
 * @param parts the stock list (to name stock parts by name)
 * @returns text, or '' when there's nothing to remember
 */
export function memoryText(type, memory, corrections = [], parts = []) {
  const partName = (id) => parts.find((p) => p.id === id)?.name ?? id;
  const notes = String(memory?.notes ?? '').trim();
  const lines = corrections.filter((c) => c.type === type).sort(newestFirst).slice(0, MAX_EXAMPLES)
    .map((c) => `- ${type === 'reading' ? readingLine(c, partName) : matchLine(c)}`);
  const out = [];
  if (notes) out.push(`What the shop's admin has told you (follow it):\n${notes}`);
  if (lines.length) out.push(`Recent corrections by the shop's admin, most recent first. Learn from them and don't repeat the mistakes:\n${lines.join('\n')}`);
  return out.join('\n\n');
}

/**
 * How the matcher's unsure guesses turned out: admin confirms or turns down
 * each one, and confirms most. Told to the AI so its confidence matches how
 * often it's right (a guess it was right about shouldn't have been a question).
 * @param uses itemUses docs (recent)
 * @param repairs serviceLog entries by id (to name the work)
 * @param auto the confidence that counts without asking (AUTO_CONFIDENCE)
 * @returns text, or '' when admin hasn't answered enough guesses yet
 */
export function guessHistory(uses, repairs = {}, { auto = 85, max = 15, min = 5 } = {}) {
  const answered = uses.filter((u) => u.by === 'ai' && u.confidence != null && u.confidence < auto && ['confirmed', 'rejected'].includes(u.status));
  if (answered.length < min) return '';
  const right = answered.filter((u) => u.status === 'confirmed').length;
  const when = (u) => String(u.checkedAt ?? u.createdAt ?? '');
  const work = (u) => {
    const e = repairs[u.logId];
    return e ? `${quote([e.itemName, e.note].filter(Boolean).join(' · '))} on ${u.vehicleName ?? e.vehicleName ?? '?'}${e.date ? ` (${e.date})` : ''}` : `work on ${u.vehicleName ?? '?'}`;
  };
  // Newest first, each item-and-work pair once, and the wrong ones always in.
  const seen = new Set();
  const once = [...answered].sort((a, b) => when(b).localeCompare(when(a)))
    .filter((u) => { const k = `${u.itemText}|${u.logId}`; return !seen.has(k) && seen.add(k); });
  const wrong = once.filter((u) => u.status === 'rejected').slice(0, Math.ceil(max / 3));
  const lines = [...once.filter((u) => u.status === 'confirmed').slice(0, max - wrong.length), ...wrong]
    .sort((a, b) => when(b).localeCompare(when(a)))
    .map((u) => `- ${quote(u.itemText ?? 'item')} -> ${work(u)}, you said ${u.confidence}%: ${u.status === 'confirmed' ? 'right' : 'wrong'}`);
  const share = right / answered.length;
  const advice = share >= 0.75
    ? `You have been too cautious. When the part is what the work fixed (or goes with it) and the truck and dates fit, give ${auto}+ even if the note is short, vague or in Spanish. Keep confidence low only when something actually doesn't fit.`
    : share <= 0.5
      ? 'You have been too sure. Give a low confidence whenever the part and the work don\'t clearly fit.'
      : 'Keep confidence low only when something actually doesn\'t fit.';
  return `How your unsure guesses (under ${auto}%) turned out: admin confirmed ${right} of ${answered.length}. ${advice}\nMost recent, newest first:\n${lines.join('\n')}`;
}
