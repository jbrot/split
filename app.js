// Split — divide a receipt by line item, then scale everyone's share to what was actually paid.

const SDK_URL = "https://cdn.jsdelivr.net/npm/@anthropic-ai/sdk@1.13.0/+esm";
const MODEL = "claude-opus-5-5";
const STORE_KEY = "split.bill.v1";
const RECENT_KEY = "split.recent.v1";
const APIKEY_KEY = "split.apikey.v1";
const PALETTE_SIZE = 8;

// ---------- storage ----------
const store = {
  get(k, fallback) {
    try { const v = localStorage.getItem(k); return v == null ? fallback : JSON.parse(v); } catch { return fallback; }
  },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} },
};

const uid = () => Math.random().toString(36).slice(2, 10);

function blankBill(people = []) {
  return {
    people, items: [],
    merchant: "", currency: "", receiptSubtotal: "", receiptTotal: "",
    paid: "", paidCurrency: "", notes: "",
  };
}

let bill = Object.assign(blankBill(), store.get(STORE_KEY, {}));
let recent = store.get(RECENT_KEY, []);
const save = () => store.set(STORE_KEY, bill);

// ---------- helpers ----------
const $ = (s) => document.querySelector(s);

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "style") el.style.cssText = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k.startsWith("--")) el.style.setProperty(k, v);
    else if (k in el && typeof v !== "string") el[k] = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid);
  return el;
}

function num(v) {
  if (typeof v === "number") return v;
  if (v == null) return NaN;
  const s = String(v).trim().replace(/[^\d.,\-]/g, "");
  if (!s) return NaN;
  // "12,50" -> 12.50 ; "1,234.50" -> 1234.50 ; "1.234,50" -> 1234.50
  const lastComma = s.lastIndexOf(","), lastDot = s.lastIndexOf(".");
  let norm = s;
  if (lastComma > lastDot) norm = s.replace(/\./g, "").replace(",", ".");
  else norm = s.replace(/,/g, "");
  return parseFloat(norm);
}

function validCurrency(c) {
  if (!c || !/^[A-Za-z]{3}$/.test(c)) return null;
  try { new Intl.NumberFormat("en", { style: "currency", currency: c }); return c.toUpperCase(); } catch { return null; }
}

function decimals(cur) {
  const c = validCurrency(cur);
  if (!c) return 2;
  return new Intl.NumberFormat("en", { style: "currency", currency: c }).resolvedOptions().maximumFractionDigits;
}

function fmt(n, cur) {
  if (!isFinite(n)) return "—";
  const c = validCurrency(cur);
  if (c) return new Intl.NumberFormat(undefined, { style: "currency", currency: c }).format(n);
  return n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

const receiptCur = () => bill.currency;
const paidCur = () => bill.paidCurrency || bill.currency;

const initials = (name) => {
  const parts = name.trim().split(/\s+/);
  return (parts.length > 1 ? parts[0][0] + parts[1][0] : parts[0][0]).toUpperCase();
};
const personColor = (p) => `var(--p${p.color % PALETTE_SIZE})`;
const personById = (id) => bill.people.find((p) => p.id === id);

let toastTimer;
function toast(msg, ms = 2600) {
  const t = $("#toast");
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}

// ---------- math ----------
function shareTotal(item) {
  return Object.values(item.shares).reduce((a, b) => a + b, 0);
}

function compute() {
  const itemsSum = bill.items.reduce((a, it) => a + (num(it.price) || 0), 0);
  const subs = Object.fromEntries(bill.people.map((p) => [p.id, 0]));
  const lines = Object.fromEntries(bill.people.map((p) => [p.id, []]));
  let unassigned = 0, unassignedCount = 0;
  for (const it of bill.items) {
    const price = num(it.price) || 0;
    const total = shareTotal(it);
    if (total <= 0) { unassigned += price; unassignedCount++; continue; }
    for (const [pid, w] of Object.entries(it.shares)) {
      if (!(pid in subs) || w <= 0) continue;
      const part = (price * w) / total;
      subs[pid] += part;
      lines[pid].push({ name: it.name || "Item", amount: part, frac: w / total });
    }
  }

  const receiptTotal = num(bill.receiptTotal);
  const paidEntered = num(bill.paid);
  let paid, paidSource;
  if (isFinite(paidEntered)) { paid = paidEntered; paidSource = "entered"; }
  else if (isFinite(receiptTotal)) { paid = receiptTotal; paidSource = "receipt total"; }
  else { paid = itemsSum; paidSource = "items total"; }

  const ratio = itemsSum !== 0 ? paid / itemsSum : NaN;

  // Round each person's share to the paid currency's smallest unit, using largest-remainder
  // so the shares add up exactly to the (assigned portion of the) amount paid.
  const unit = Math.pow(10, decimals(paidCur()));
  const exact = bill.people.map((p) => ({ id: p.id, v: subs[p.id] * (isFinite(ratio) ? ratio : 1) * unit }));
  const target = Math.round(exact.reduce((a, e) => a + e.v, 0));
  const floored = exact.map((e) => ({ ...e, f: Math.floor(e.v) }));
  let remaining = target - floored.reduce((a, e) => a + e.f, 0);
  [...floored].sort((a, b) => (b.v - b.f) - (a.v - a.f)).forEach((e) => { if (remaining > 0) { e.f++; remaining--; } });
  const owed = Object.fromEntries(floored.map((e) => [e.id, e.f / unit]));

  return { itemsSum, subs, lines, unassigned, unassignedCount, paid, paidSource, ratio, owed };
}

// ---------- people ----------
function addPeople(text) {
  const names = text.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
  for (const name of names) {
    if (bill.people.some((p) => p.name.toLowerCase() === name.toLowerCase())) continue;
    const used = new Set(bill.people.map((p) => p.color % PALETTE_SIZE));
    let color = 0;
    while (used.has(color) && color < PALETTE_SIZE) color++;
    bill.people.push({ id: uid(), name, color: color < PALETTE_SIZE ? color : bill.people.length });
    recent = [name, ...recent.filter((r) => r.toLowerCase() !== name.toLowerCase())].slice(0, 16);
  }
  store.set(RECENT_KEY, recent);
  save(); render();
}

function removePerson(id) {
  const p = personById(id);
  const used = bill.items.filter((it) => it.shares[id]).length;
  if (used && !confirm(`Remove ${p.name}? They're on ${used} item${used > 1 ? "s" : ""}.`)) return;
  bill.people = bill.people.filter((x) => x.id !== id);
  for (const it of bill.items) delete it.shares[id];
  save(); render();
}

function renderPeople() {
  const box = $("#people");
  box.replaceChildren(...bill.people.map((p) =>
    h("span", { class: "person-tag", "--pc": personColor(p) },
      h("span", { class: "dot" }, initials(p.name)),
      p.name,
      h("button", { class: "x", "aria-label": `Remove ${p.name}`, onclick: () => removePerson(p.id) }, "×"))));
  $("#peopleCount").textContent = bill.people.length ? `${bill.people.length}` : "";
  const present = new Set(bill.people.map((p) => p.name.toLowerCase()));
  const sugg = recent.filter((r) => !present.has(r.toLowerCase())).slice(0, 10);
  $("#recent").replaceChildren(...sugg.map((name) => h("button", { type: "button", onclick: () => addPeople(name) }, `+ ${name}`)));
}

// ---------- items ----------
function toggleShare(item, pid) {
  if (item.shares[pid]) delete item.shares[pid];
  else item.shares[pid] = 1;
}

function toggleAll(item) {
  const allOn = bill.people.length && bill.people.every((p) => item.shares[p.id]);
  item.shares = allOn ? {} : Object.fromEntries(bill.people.map((p) => [p.id, 1]));
}

function isUneven(item) {
  const ws = Object.values(item.shares);
  return ws.length > 1 && ws.some((w) => w !== ws[0]);
}

function itemRow(item) {
  const price = num(item.price);
  const total = shareTotal(item);
  const allOn = bill.people.length > 0 && bill.people.every((p) => item.shares[p.id]);
  const uneven = isUneven(item);
  const n = Object.keys(item.shares).length;
  const qty = num(item.qty);

  const chips = bill.people.map((p) => {
    const on = !!item.shares[p.id];
    return h("button", {
      class: "chip" + (on ? " on" : ""), "--pc": personColor(p), "aria-pressed": String(on),
      onclick: () => { toggleShare(item, p.id); save(); updateRow(item); renderResults(); },
    }, h("span", { class: "dot" }, initials(p.name)), p.name.split(/\s+/)[0],
      on && uneven ? h("span", { class: "w" }, `×${item.shares[p.id]}`) : null);
  });
  if (bill.people.length > 1) {
    chips.push(h("button", {
      class: "chip all" + (allOn ? " on" : ""), "aria-pressed": String(allOn),
      onclick: () => { toggleAll(item); save(); updateRow(item); renderResults(); },
    }, "All"));
  }

  let shareText = null;
  if (n > 1 && isFinite(price)) {
    shareText = uneven
      ? "Uneven split · " + Object.entries(item.shares).map(([pid, w]) => `${personById(pid)?.name.split(/\s+/)[0]} ${fmt((price * w) / total, receiptCur())}`).join(" · ")
      : `${fmt(price / n, receiptCur())} each`;
  }

  return h("div", { class: "item" + (total > 0 ? "" : " unassigned"), "data-id": item.id },
    h("button", { class: "item-main", onclick: () => openItemSheet(item.id) },
      h("span", { class: "item-name" },
        qty > 1 ? h("span", { class: "item-qty" }, `${qty}× `) : null,
        item.name || h("i", { style: "color:var(--muted)" }, "Unnamed item")),
      h("span", { class: "item-price" }, fmt(price, receiptCur()))),
    bill.people.length
      ? h("div", { class: "chips" }, chips)
      : h("p", { class: "hint" }, "Add people above to assign this item."),
    shareText ? h("div", { class: "item-share" }, shareText) : null);
}

function updateRow(item) {
  const old = document.querySelector(`.item[data-id="${item.id}"]`);
  if (old) old.replaceWith(itemRow(item));
  else renderItems();
}

function renderItems() {
  const area = $("#itemsArea");
  if (!bill.items.length) {
    area.replaceChildren(h("div", { class: "empty" },
      h("p", {}, "Scan a receipt or enter items by hand."),
      h("label", { class: "btn primary" }, "Scan receipt",
        h("input", { type: "file", class: "vh scan-input", accept: "image/*,application/pdf", multiple: true, onchange: onScanInput })),
      h("button", { class: "btn ghost", onclick: addItem }, "Add item manually")));
    $("#itemsCount").textContent = "";
    return;
  }
  const { unassignedCount } = compute();
  area.replaceChildren(
    h("div", { class: "items" }, bill.items.map(itemRow)),
    h("div", { class: "list-actions" },
      h("button", { class: "btn", onclick: addItem }, "+ Add item"),
      unassignedCount && bill.people.length
        ? h("button", { class: "btn", onclick: splitRestEvenly }, "Split rest evenly")
        : null));
  $("#itemsCount").textContent = `${bill.items.length} item${bill.items.length > 1 ? "s" : ""}`;
}

function splitRestEvenly() {
  for (const it of bill.items) if (shareTotal(it) <= 0) it.shares = Object.fromEntries(bill.people.map((p) => [p.id, 1]));
  save(); render();
}

function addItem() {
  const it = { id: uid(), name: "", qty: 1, price: "", shares: {} };
  bill.items.push(it);
  save(); render();
  openItemSheet(it.id, true);
}

// ---------- item sheet ----------
function openItemSheet(id, isNew = false) {
  const dlg = $("#itemSheet");
  const item = bill.items.find((i) => i.id === id);
  if (!item) return;

  const commit = () => { save(); updateRow(item); renderResults(); };

  const shareRows = h("div");
  const drawShares = () => {
    const total = shareTotal(item);
    const price = num(item.price);
    shareRows.replaceChildren(...bill.people.map((p) => {
      const w = item.shares[p.id] || 0;
      const set = (v) => {
        v = Math.max(0, Math.round(v * 100) / 100);
        if (v > 0) item.shares[p.id] = v; else delete item.shares[p.id];
        commit(); drawShares();
      };
      const input = h("input", { inputmode: "decimal", value: String(w), "aria-label": `${p.name} shares`,
        onchange: (e) => set(num(e.target.value) || 0), onfocus: (e) => e.target.select() });
      return h("div", { class: "share-row", "--pc": personColor(p) },
        h("span", { class: "dot" }, initials(p.name)),
        h("span", { class: "name" }, p.name),
        h("span", { class: "amt" }, w > 0 && isFinite(price) ? fmt((price * w) / total, receiptCur()) : ""),
        h("div", { class: "stepper" },
          h("button", { type: "button", "aria-label": "Less", onclick: () => set(w - 1) }, "−"),
          input,
          h("button", { type: "button", "aria-label": "More", onclick: () => set(w + 1) }, "+")));
    }));
  };
  drawShares();

  const qty = num(item.qty);
  const canSplitQty = Number.isInteger(qty) && qty > 1 && qty <= 50;

  const nameInput = h("input", { class: "field", value: item.name, placeholder: "Item name", enterkeyhint: "next",
    oninput: (e) => { item.name = e.target.value; commit(); },
    onkeydown: (e) => { if (e.key === "Enter") { e.preventDefault(); priceInput.focus(); } } });
  const priceInput = h("input", { class: "field", enterkeyhint: "done", value: item.price === "" ? "" : String(item.price), placeholder: "0.00", inputmode: "decimal",
    oninput: (e) => { item.price = e.target.value; commit(); drawShares(); } });
  const qtyInput = h("input", { class: "field", value: String(item.qty ?? 1), inputmode: "numeric",
    oninput: (e) => { item.qty = e.target.value; commit(); } });

  dlg.replaceChildren(
    h("div", { class: "sheet-grip" }),
    h("form", { method: "dialog", class: "sheet-body" },
      h("h3", {}, isNew ? "New item" : "Edit item"),
      h("div", { class: "fieldset" }, h("label", {}, "Name"), nameInput),
      h("div", { class: "two" },
        h("div", { class: "fieldset" }, h("label", {}, "Line price"), priceInput),
        h("div", { class: "fieldset" }, h("label", {}, "Qty"), qtyInput)),
      bill.people.length ? h("div", { class: "fieldset" },
        h("label", {}, "Shares — set different numbers for an uneven split"),
        shareRows) : null,
      h("div", { class: "sheet-actions" },
        canSplitQty ? h("button", { type: "button", class: "btn", onclick: () => { splitByQty(item); dlg.close(); } }, `Split into ${qty} rows`) : null,
        h("button", { type: "button", class: "btn danger", onclick: () => {
          bill.items = bill.items.filter((i) => i.id !== item.id); save(); render(); dlg.close();
        } }, "Delete")),
      h("button", { class: "btn primary", value: "done" }, "Done")));

  dlg.onclose = () => {
    // drop untouched new rows
    if (isNew && !item.name && !isFinite(num(item.price))) { bill.items = bill.items.filter((i) => i.id !== item.id); save(); render(); }
  };
  dlg.showModal();
  if (isNew) nameInput.focus();
}

function splitByQty(item) {
  const qty = num(item.qty);
  const price = num(item.price);
  const unitCents = Math.round((price * 100) / qty);
  const rows = Array.from({ length: qty }, (_, i) => ({
    id: uid(), name: item.name, qty: 1,
    // last row absorbs rounding so the total is unchanged
    price: i < qty - 1 ? unitCents / 100 : Math.round(price * 100 - unitCents * (qty - 1)) / 100,
    shares: {},
  }));
  const idx = bill.items.indexOf(item);
  bill.items.splice(idx, 1, ...rows);
  save(); render();
}

// ---------- results ----------
function renderResults() {
  const r = compute();
  const rc = receiptCur(), pc = paidCur();

  // sanity check card
  const subtotal = num(bill.receiptSubtotal);
  const diff = isFinite(subtotal) ? r.itemsSum - subtotal : NaN;
  const matches = isFinite(diff) && Math.abs(diff) < 0.005;
  const subInput = h("input", { class: "field inline-num", inputmode: "decimal", value: bill.receiptSubtotal ?? "", placeholder: "—",
    "aria-label": "Receipt subtotal",
    onchange: (e) => { bill.receiptSubtotal = e.target.value; save(); renderResults(); } });
  $("#checkCard").replaceChildren(
    h("div", { class: "row" }, h("span", { class: "label" }, "Items total"), h("span", { class: "val" }, fmt(r.itemsSum, rc))),
    h("div", { class: "row" }, h("span", { class: "label" }, "Receipt subtotal"), subInput),
    isFinite(diff) ? h("div", { class: "row" },
      h("span", { class: "label" }, "Check"),
      h("span", { class: "val " + (matches ? "status-ok" : "status-warn") }, matches ? "✓ Matches" : `Off by ${fmt(diff, rc)}`)) : null,
    r.unassigned !== 0 || r.unassignedCount ? h("div", { class: "row" },
      h("span", { class: "label" }, `Unassigned (${r.unassignedCount})`),
      h("span", { class: "val status-warn" }, fmt(r.unassigned, rc))) : null,
    isFinite(r.ratio) ? h("div", { class: "row" },
      h("span", { class: "label" }, "Multiplier (tax, tip, fees, FX)"),
      h("span", { class: "val" }, `×${r.ratio.toFixed(4)}`)) : null);

  // paid hint + tip shortcuts
  const paidEl = $("#paid");
  paidEl.placeholder = isFinite(r.paid) ? r.paid.toFixed(decimals(pc)) : "0.00";
  $("#paidHint").textContent = r.paidSource === "entered"
    ? (bill.paidCurrency && bill.currency && bill.paidCurrency.toUpperCase() !== bill.currency.toUpperCase()
      ? `Receipt in ${bill.currency.toUpperCase()}, paid in ${bill.paidCurrency.toUpperCase()} — the multiplier handles conversion.`
      : "Include tax, tip, and fees: whatever actually left your account.")
    : `Using the ${r.paidSource}. Enter what you actually paid (with tip), in any currency.`;
  const total = num(bill.receiptTotal);
  const base = isFinite(subtotal) ? subtotal : r.itemsSum;
  const sameCur = !bill.paidCurrency || !bill.currency || bill.paidCurrency.toUpperCase() === bill.currency.toUpperCase();
  $("#tips").replaceChildren(...(isFinite(total) && sameCur ? [h("span", { class: "hint" }, "Add tip"), ...[15, 18, 20, 22].map((pct) =>
    h("button", { class: "btn small", onclick: () => {
      const d = decimals(pc);
      bill.paid = (total + (base * pct) / 100).toFixed(d);
      paidEl.value = bill.paid; save(); renderResults();
    } }, `${pct}%`))] : []));

  // per-person
  const owedBox = $("#owed");
  const openIds = new Set([...owedBox.querySelectorAll("details[open]")].map((d) => d.dataset.id));
  owedBox.replaceChildren(...bill.people.map((p) =>
    h("details", { "data-id": p.id, open: openIds.has(p.id) },
      h("summary", { "--pc": personColor(p) },
        h("span", { class: "dot" }, initials(p.name)),
        h("span", { class: "who" }, h("b", {}, p.name),
          h("small", {}, `${fmt(r.subs[p.id], rc)}${isFinite(r.ratio) ? ` × ${r.ratio.toFixed(4)}` : ""}`)),
        h("span", { class: "amt" }, fmt(r.owed[p.id], pc))),
      h("ul", {}, r.lines[p.id].length
        ? r.lines[p.id].map((l) => h("li", {},
          h("span", {}, l.name + (l.frac < 1 ? ` (${fracLabel(l.frac)})` : "")),
          h("span", {}, fmt(l.amount, rc))))
        : h("li", {}, h("span", {}, "No items yet"))))));

  // bottom bar
  const assignedOwed = Object.values(r.owed).reduce((a, b) => a + b, 0);
  $("#barStatus").replaceChildren(
    !bill.items.length ? h("span", {}, "No items yet")
      : r.unassignedCount ? h("span", { class: "status-warn" }, h("b", {}, fmt(r.unassigned, rc)), `${r.unassignedCount} item${r.unassignedCount > 1 ? "s" : ""} unassigned`)
        : h("span", { class: "status-ok" }, h("b", {}, fmt(assignedOwed, pc)), "All items assigned ✓"));

  $("#title").textContent = bill.merchant || "Split";
}

function fracLabel(f) {
  for (const d of [2, 3, 4, 5, 6, 8, 10]) {
    const n = Math.round(f * d);
    if (Math.abs(n / d - f) < 1e-9) return `${n}/${d}`;
  }
  return `${Math.round(f * 100)}%`;
}

function render() { renderPeople(); renderItems(); renderResults(); renderNotes(); }

function renderNotes() {
  $("#notes").replaceChildren(bill.notes
    ? h("div", { class: "banner" }, h("p", {}, bill.notes),
      h("button", { "aria-label": "Dismiss", onclick: () => { bill.notes = ""; save(); renderNotes(); } }, "×"))
    : "");
}

// ---------- scanning ----------
const RECEIPT_SCHEMA = {
  type: "object",
  properties: {
    merchant: { type: "string" },
    currency: { type: "string", description: "ISO 4217 code of the prices on the receipt, e.g. USD, EUR, JPY." },
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          quantity: { type: "number" },
          price: { type: "number", description: "Line total for this row (quantity x unit price, after any per-item discount)." },
        },
        required: ["name", "quantity", "price"],
        additionalProperties: false,
      },
    },
    subtotal: { type: ["number", "null"] },
    tax: { type: ["number", "null"] },
    tip: { type: ["number", "null"] },
    total: { type: ["number", "null"] },
    notes: { type: "string", description: "Anything the user should double-check (illegible rows, sums that don't match). Empty if none." },
  },
  required: ["merchant", "currency", "items", "subtotal", "tax", "tip", "total", "notes"],
  additionalProperties: false,
};

const PROMPT = `Extract the purchased line items from this receipt. If there are several images, they are parts of the same receipt; don't double-count overlapping rows.

- One entry per printed line item. Keep the item name as printed, in a short readable form (expand obvious abbreviations only if certain).
- \`price\` is the line total for the row, not the unit price. Use negative prices for discounts/comps listed above the subtotal.
- Do NOT include subtotal, tax, tip, service charge, fees, or totals as items; put them in their own fields (null if absent). \`total\` is the final amount due as printed.
- Fold modifiers printed beneath an item with their own price (e.g. "+ avocado 2.00") into the parent item's price.
- Check that the items sum to the printed subtotal. If they don't, re-read the receipt; if it still doesn't match, explain briefly in \`notes\`.`;

let sdkPromise;
const loadSdk = () => (sdkPromise ??= import(SDK_URL).then((m) => m.default));

async function fileToBlock(file) {
  if (file.type === "application/pdf") {
    return { type: "document", source: { type: "base64", media_type: "application/pdf", data: await toBase64(file) } };
  }
  // Downscale on-device: phone photos are huge, and smaller uploads are much faster on cellular.
  const MAX_EDGE = 2400, MAX_PIXELS = 4_000_000;
  let bmp;
  try { bmp = await createImageBitmap(file, { imageOrientation: "from-image" }); }
  catch { throw new Error(`Can't read ${file.name || "that image"}. Try a JPEG or PNG.`); }
  let scale = Math.min(1, MAX_EDGE / Math.max(bmp.width, bmp.height));
  scale = Math.min(scale, Math.sqrt(MAX_PIXELS / (bmp.width * bmp.height)));
  const w = Math.round(bmp.width * scale), hgt = Math.round(bmp.height * scale);
  const canvas = document.createElement("canvas");
  canvas.width = w; canvas.height = hgt;
  canvas.getContext("2d").drawImage(bmp, 0, 0, w, hgt);
  bmp.close?.();
  const blob = await new Promise((res) => canvas.toBlob(res, "image/jpeg", 0.85));
  return { type: "image", source: { type: "base64", media_type: "image/jpeg", data: await toBase64(blob) } };
}

function toBase64(blob) {
  return new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => res(String(fr.result).split(",")[1]);
    fr.onerror = () => rej(fr.error);
    fr.readAsDataURL(blob);
  });
}

let scanAbort;

async function onScanInput(e) {
  const files = [...e.target.files];
  e.target.value = "";
  if (!files.length) return;
  const apiKey = store.get(APIKEY_KEY, "");
  if (!apiKey) { openSettings("Add your Anthropic API key to scan receipts."); return; }
  if (bill.items.length && !confirm("Replace the current items with this receipt?")) return;

  const overlay = $("#scanning"), preview = $("#scanPreview");
  const firstImage = files.find((f) => f.type.startsWith("image/"));
  if (firstImage) { preview.src = URL.createObjectURL(firstImage); preview.hidden = false; } else preview.hidden = true;
  overlay.hidden = false;
  scanAbort = new AbortController();

  try {
    const [Anthropic, blocks] = await Promise.all([loadSdk(), Promise.all(files.map(fileToBlock))]);
    const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 2 });
    let response;
    try {
      response = await client.beta.messages.create({
        model: MODEL,
        max_tokens: 16000,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        output_config: { effort: "medium", format: { type: "json_schema", schema: RECEIPT_SCHEMA } },
        messages: [{ role: "user", content: [...blocks, { type: "text", text: PROMPT }] }],
      }, { signal: scanAbort.signal });
    } catch (err) {
      throw new Error(describeApiError(Anthropic, err));
    }
    if (response.stop_reason === "refusal") throw new Error("Claude couldn't read this image. Try another photo.");
    if (response.stop_reason === "max_tokens") throw new Error("Receipt too long to read in one go. Try photographing it in parts.");
    const text = response.content.filter((b) => b.type === "text").map((b) => b.text).join("");
    applyScan(JSON.parse(text));
  } catch (err) {
    if (scanAbort.signal.aborted) return;
    console.error(err);
    alert(err.message || "Scan failed.");
  } finally {
    overlay.hidden = true;
    if (preview.src) URL.revokeObjectURL(preview.src);
    preview.removeAttribute("src");
  }
}

function describeApiError(Anthropic, err) {
  if (err instanceof Anthropic.APIUserAbortError) return "Cancelled.";
  if (err instanceof Anthropic.AuthenticationError) return "Your API key was rejected. Check it in Settings.";
  if (err instanceof Anthropic.PermissionDeniedError) return "Your API key doesn't have access to this model.";
  if (err instanceof Anthropic.RateLimitError) return "Rate limited by the Claude API. Wait a moment and try again.";
  if (err instanceof Anthropic.BadRequestError) return `Claude rejected the request: ${err.message}`;
  if (err instanceof Anthropic.APIStatusError) return `Claude API error (${err.status}). Try again.`;
  if (err instanceof Anthropic.APIConnectionError) return "Couldn't reach the Claude API. Check your connection.";
  return err.message || "Scan failed.";
}

function applyScan(data) {
  const round = (v) => (typeof v === "number" ? Math.round(v * 100) / 100 : "");
  bill.items = (data.items || []).map((it) => ({
    id: uid(), name: it.name || "", qty: it.quantity || 1, price: round(it.price), shares: {},
  }));
  bill.merchant = data.merchant || "";
  bill.currency = validCurrency(data.currency) || "";
  bill.receiptSubtotal = data.subtotal != null ? String(round(data.subtotal)) : "";
  bill.receiptTotal = data.total != null ? String(round(data.total)) : "";
  bill.paid = "";
  bill.notes = data.notes || "";
  $("#paid").value = "";
  save(); render();
  toast(`Found ${bill.items.length} item${bill.items.length === 1 ? "" : "s"}`);
  if (!bill.people.length) $("#personInput").focus();
}

// ---------- settings ----------
function openSettings(message) {
  const dlg = $("#settingsSheet");
  const keyInput = h("input", { class: "field", type: "password", value: store.get(APIKEY_KEY, ""), placeholder: "sk-ant-…",
    autocomplete: "off", autocapitalize: "off", spellcheck: false });
  dlg.replaceChildren(
    h("div", { class: "sheet-grip" }),
    h("form", { method: "dialog", class: "sheet-body", onsubmit: () => {
      const v = keyInput.value.trim();
      if (v) store.set(APIKEY_KEY, v); else store.del(APIKEY_KEY);
    } },
      h("h3", {}, "Settings"),
      message ? h("div", { class: "banner" }, h("p", {}, message)) : null,
      h("div", { class: "fieldset" },
        h("label", {}, "Anthropic API key"),
        keyInput,
        h("p", { class: "hint" }, "Stored only in this browser and sent only to api.anthropic.com when you scan. Create one at console.anthropic.com.")),
      h("div", { class: "fieldset" },
        h("label", {}, "Receipt currency"),
        h("input", { class: "field", value: bill.currency, maxlength: 3, placeholder: "e.g. USD", autocapitalize: "characters",
          oninput: (e) => { bill.currency = e.target.value.toUpperCase(); save(); render(); } })),
      h("div", { class: "sheet-actions" },
        h("button", { type: "button", class: "btn danger", onclick: () => {
          if (!confirm("Forget saved people suggestions?")) return;
          recent = []; store.set(RECENT_KEY, recent); render();
        } }, "Clear name history")),
      h("button", { class: "btn primary", value: "save" }, "Save")));
  dlg.showModal();
}

// ---------- wiring ----------
$("#addPersonForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const input = $("#personInput");
  if (input.value.trim()) addPeople(input.value);
  input.value = "";
});
document.querySelectorAll(".scan-input").forEach((el) => el.addEventListener("change", onScanInput));
$("#cancelScan").addEventListener("click", () => { scanAbort?.abort(); $("#scanning").hidden = true; });
$("#settingsBtn").addEventListener("click", () => openSettings());
$("#newBill").addEventListener("click", () => {
  if (bill.items.length && !confirm("Start a new bill? People are kept; items and totals are cleared.")) return;
  bill = blankBill(bill.people);
  $("#paid").value = ""; $("#paidCur").value = "";
  save(); render(); window.scrollTo({ top: 0, behavior: "smooth" });
});
$("#paid").addEventListener("input", (e) => { bill.paid = e.target.value; save(); renderResults(); });
$("#paidCur").addEventListener("input", (e) => { bill.paidCurrency = e.target.value.toUpperCase(); save(); renderResults(); });
$("#barBtn").addEventListener("click", () => $("#results").scrollIntoView({ behavior: "smooth" }));
$("#shareBtn").addEventListener("click", shareSummary);

// Tap the backdrop to close sheets.
document.querySelectorAll("dialog.sheet").forEach((d) => d.addEventListener("click", (e) => { if (e.target === d) d.close(); }));

async function shareSummary() {
  const r = compute();
  const pc = paidCur();
  const lines = [
    `${bill.merchant || "Bill"}: ${fmt(r.paid, pc)} total`,
    ...bill.people.map((p) => `${p.name}: ${fmt(r.owed[p.id], pc)}`),
  ];
  if (r.unassignedCount) lines.push(`(${fmt(r.unassigned, receiptCur())} unassigned)`);
  const text = lines.join("\n");
  try {
    if (navigator.share) { await navigator.share({ text }); return; }
  } catch (e) { if (e.name === "AbortError") return; }
  try { await navigator.clipboard.writeText(text); toast("Copied to clipboard"); }
  catch { prompt("Copy this:", text); }
}

$("#paid").value = bill.paid || "";
$("#paidCur").value = bill.paidCurrency || "";
render();
