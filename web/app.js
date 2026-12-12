// Split — divide a receipt by line item, then scale everyone's share to what was actually paid.

// Where receipts are sent for reading. Override in config.js (e.g. a Lambda URL when hosted on S3).
const SCAN_ENDPOINT = window.SPLIT_CONFIG?.scanEndpoint || "api/scan";
// When set (the hosted app), scanning needs Google sign-in. The local dev server doesn't.
const GOOGLE_CLIENT_ID = window.SPLIT_CONFIG?.googleClientId || "";
const GIS_URL = "https://accounts.google.com/gsi/client";
// HEIC decoder for browsers that can't open iPhone photos natively; loaded only when needed.
const HEIC_URL = "./vendor/heic-to-1.6.7/heic-to.js";
const STORE_KEY = "split.bill.v1";
const RECENT_KEY = "split.recent.v1";
const IMAGES_KEY = "split.images.v1";
const AUTH_KEY = "split.auth.v1";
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
    merchant: "", currency: "", receiptSubtotal: "", receiptTotal: "", receiptTip: "", fees: [], subtotalBox: null, totalBox: null,
    paid: "", paidCurrency: "", notes: "",
  };
}

let bill = Object.assign(blankBill(), store.get(STORE_KEY, {}));
bill.fees = (bill.fees || []).map((f) => (f.id ? f : { ...f, id: uid() }));
let recent = store.get(RECENT_KEY, []);

// Google sign-in: { token, email, exp }. The ID token goes with each scan; it lasts an hour.
let auth = store.get(AUTH_KEY, null);
const save = () => store.set(STORE_KEY, bill);

// Receipt photos from the last scan, used to show each item's line of the receipt.
// Stored as data URLs (so they survive a reload); displayed via blob URLs.
let images = [];
function dataUrlToObjectUrl(src) {
  try {
    const [head, b64] = src.split(",");
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return URL.createObjectURL(new Blob([bytes], { type: head.slice(5).split(";")[0] }));
  } catch { return src; }
}
function setImages(list, persist = true) {
  for (const img of images) if (img?.url?.startsWith("blob:")) URL.revokeObjectURL(img.url);
  images = list.map((i) => (i ? { ...i, url: dataUrlToObjectUrl(i.src) } : null));
  if (!persist) return;
  try { localStorage.setItem(IMAGES_KEY, JSON.stringify(list)); }
  catch { store.del(IMAGES_KEY); } // over quota: keep in memory for this session only
}
setImages(store.get(IMAGES_KEY, []), false);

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

let renamingId = null;

function finishRename(id, value) {
  renamingId = null;
  const p = personById(id);
  const name = (value ?? "").trim();
  if (p && name && name !== p.name) {
    // Replace the old spelling in the suggestions too, so typos don't linger.
    recent = [name, ...recent.filter((r) => r.toLowerCase() !== p.name.toLowerCase() && r.toLowerCase() !== name.toLowerCase())].slice(0, 16);
    store.set(RECENT_KEY, recent);
    p.name = name;
    save(); render();
  } else renderPeople();
}

function renderPeople() {
  const box = $("#people");
  let focusInput = null;
  box.replaceChildren(...bill.people.map((p) => {
    let label;
    if (p.id === renamingId) {
      let done = false;
      const finish = (value) => { if (!done) { done = true; finishRename(p.id, value); } };
      label = focusInput = h("input", { class: "pname-input", value: p.name, enterkeyhint: "done", autocapitalize: "words",
        autocomplete: "off", "aria-label": `Rename ${p.name}`,
        onkeydown: (e) => {
          if (e.key === "Enter") { e.preventDefault(); finish(e.target.value); }
          if (e.key === "Escape") finish(null);
        },
        onblur: (e) => finish(e.target.value) });
    } else {
      label = h("button", { class: "pname", "aria-label": `Rename ${p.name}`,
        onclick: () => { renamingId = p.id; renderPeople(); } }, p.name);
    }
    return h("span", { class: "person-tag", "--pc": personColor(p) },
      h("span", { class: "dot" }, initials(p.name)),
      label,
      h("button", { class: "x", "aria-label": `Remove ${p.name}`, onclick: () => removePerson(p.id) }, "×"));
  }));
  if (focusInput) { focusInput.focus(); focusInput.select(); }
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

  const nameLine = () => h("span", { class: "item-name" },
    qty > 1 ? h("span", { class: "item-qty" }, `${qty}× `) : null,
    item.name || h("i", { style: "color:var(--muted)" }, "Unnamed item"));
  const main = h("div", { class: "pane" },
    h("button", { class: "item-main", onclick: () => openItemSheet(item.id) },
      nameLine(),
      h("span", { class: "item-price" }, fmt(price, receiptCur()))),
    bill.people.length
      ? h("div", { class: "chips" }, chips)
      : h("p", { class: "hint" }, "Add people above to assign this item."),
    shareText ? h("div", { class: "item-share" }, shareText) : null);

  return h("div", { class: "item" + (total > 0 ? "" : " unassigned"), "data-id": item.id, "data-key": "item:" + item.id }, main);
}

// The slice of the receipt photo that an item was read from, with a little padding for context.
function cropEl(box) {
  const img = box && images[box.image];
  if (!img) return null;
  const padY = Math.max(6, (box.y1 - box.y0) * 0.4), padX = 10;
  const x0 = Math.max(0, box.x0 - padX), x1 = Math.min(1000, box.x1 + padX);
  const y0 = Math.max(0, box.y0 - padY), y1 = Math.min(1000, box.y1 + padY);
  const cw = (x1 - x0) / 1000, ch = (y1 - y0) / 1000;
  return h("div", { class: "crop", style: `aspect-ratio: ${(cw * img.w).toFixed(1)} / ${(ch * img.h).toFixed(1)}` },
    h("img", { src: img.url, alt: "Receipt line", draggable: false,
      style: `width: ${100 / cw}%; left: ${-x0 / 10 / cw}%; top: ${-y0 / 10 / ch}%` }),
    // Outline the item's own line and dim the neighbouring lines shown for context.
    h("div", { class: "mark", style: `left: ${((box.x0 - x0) / (x1 - x0)) * 100}%; top: ${((box.y0 - y0) / (y1 - y0)) * 100}%;`
      + ` width: ${((box.x1 - box.x0) / (x1 - x0)) * 100}%; height: ${((box.y1 - box.y0) / (y1 - y0)) * 100}%` }));
}

function updateRow(item) {
  const old = document.querySelector(`.item[data-id="${item.id}"]`);
  if (old) old.replaceWith(itemRow(item));
  else renderItems();
  if (itemsPanel.open) itemsPanel.layout();
}

// ---------- receipt panels ----------
// Swiping a row left (an item, a fee, the subtotal, …) slides the receipt photo over that
// section, lined up so the row's printed line sits where the row was, outlined; tap the outline
// to edit. Each section's "Receipt ⇆" button shows the plain receipt.

// Everything on the bill that can point at a line of the receipt photo.
function receiptEntries() {
  const list = [
    ...bill.items.map((it) => ({ key: "item:" + it.id, box: it.box, label: it.name || "item", edit: () => openItemSheet(it.id) })),
    ...bill.fees.map((f) => ({ key: "fee:" + f.id, box: f.box, label: f.name || "fee", edit: () => openFeeSheet(f.id) })),
    { key: "subtotal", box: bill.subtotalBox, label: "subtotal", edit: () => openAmountSheet("subtotal") },
    { key: "total", box: bill.totalBox, label: "total", edit: () => openAmountSheet("total") },
  ];
  return list.map((e) => ({ ...e, box: e.box && images[e.box.image] ? e.box : null }));
}
const entryFor = (key) => receiptEntries().find((e) => e.key === key && e.box);

function createReceiptPanel({ wrap, el, area, kind, closeLabel }) {
  const P = { open: false, key: null, anchorY: null };
  const mine = (e) => (kind === "items") === e.key.startsWith("item:");
  let closeTimer;

  P.available = () => receiptEntries().some((e) => e.box);

  P.layout = (key = P.key, anchorY = P.anchorY) => {
    const all = receiptEntries().filter((e) => e.box);
    const entry = key ? all.find((e) => e.key === key) : null;
    const imgIdx = (entry ?? all.find(mine) ?? all[0])?.box.image;
    const img = imgIdx != null ? images[imgIdx] : null;
    if (!img) return false;
    const onImage = all.filter((e) => e.box.image === imgIdx);
    P.key = entry ? key : null;
    P.anchorY = anchorY;

    // Fit the receipt column (the span of every detected line, plus a margin) to the panel's width.
    let ux0 = Math.min(...onImage.map((e) => e.box.x0)), ux1 = Math.max(...onImage.map((e) => e.box.x1));
    const margin = (ux1 - ux0) * 0.06;
    ux0 = Math.max(0, ux0 - margin); ux1 = Math.min(1000, ux1 + margin);
    const scale = wrap.clientWidth / (((ux1 - ux0) / 1000) * img.w);
    const dw = img.w * scale, dh = img.h * scale;
    const X = (v) => (v / 1000) * dw, Y = (v) => (v / 1000) * dh;
    const left = -X(ux0);
    const firstOfMine = onImage.filter(mine).length ? onImage.filter(mine) : onImage;
    const top = entry && anchorY != null
      ? anchorY - Y((entry.box.y0 + entry.box.y1) / 2)
      : 56 - Y(Math.min(...firstOfMine.map((e) => e.box.y0)));

    el.replaceChildren(
      h("img", { src: img.url, alt: "Receipt", draggable: false,
        style: `width:${dw}px; height:${dh}px; left:${left}px; top:${top}px` }),
      // Only the swiped row's line is outlined (tap it to edit); the header button shows the plain receipt.
      entry ? h("button", {
        class: "rmark", "aria-label": `Edit ${entry.label}`,
        style: `left:${left + X(entry.box.x0) - 4}px; top:${top + Y(entry.box.y0) - 3}px;`
          + ` width:${X(entry.box.x1 - entry.box.x0) + 8}px; height:${Y(entry.box.y1 - entry.box.y0) + 6}px`,
        onclick: entry.edit,
      }) : "",
      h("button", { class: "btn small receipt-close", onclick: () => P.close() }, closeLabel));
    return true;
  };

  P.setX = (x, animate) => {
    el.classList.toggle("dragging", !animate);
    el.style.transform = `translateX(${x}px)`;
  };
  P.show = () => {
    clearTimeout(closeTimer);
    el.hidden = false;
    wrap.classList.add("open");
  };
  P.openAt = (key = null, anchorY = null) => {
    if (!P.layout(key, anchorY)) return;
    if (!P.open && el.hidden) {
      P.show();
      P.setX(wrap.clientWidth, false);
      el.getBoundingClientRect(); // commit the off-screen start position so the slide animates
    }
    P.open = true;
    P.setX(0, true);
  };
  P.close = () => {
    P.open = false;
    P.setX(wrap.clientWidth, true);
    clearTimeout(closeTimer);
    closeTimer = setTimeout(() => { if (!P.open) P.hideNow(); }, 280);
  };
  P.hideNow = () => {
    P.open = false;
    el.hidden = true;
    wrap.classList.remove("open");
    el.replaceChildren();
  };
  P.toggle = () => (P.open ? P.close() : P.openAt());

  trackHorizontalDrag(area, {
    dir: -1,
    canStart: (e) => {
      const row = e.target.closest("[data-key]");
      return !P.open && !!(row && entryFor(row.dataset.key));
    },
    onStart: (e) => {
      const row = e.target.closest("[data-key]");
      const r = row.getBoundingClientRect(), w = wrap.getBoundingClientRect();
      P.layout(row.dataset.key, r.top + r.height / 2 - w.top);
      P.show();
    },
    onMove: (dx) => P.setX(Math.max(0, wrap.clientWidth + dx), false),
    onEnd: (dx) => (dx < -wrap.clientWidth * 0.2 ? P.openAt(P.key, P.anchorY) : P.close()),
  });
  trackHorizontalDrag(el, {
    dir: 1,
    canStart: () => P.open,
    onStart: () => {},
    onMove: (dx) => P.setX(Math.max(0, dx), false),
    onEnd: (dx) => (dx > wrap.clientWidth * 0.2 ? P.close() : P.openAt(P.key, P.anchorY)),
  });
  return P;
}

// A drag that ends over a button shouldn't also click it.
function swallowNextClick() {
  const stop = (e) => { e.stopPropagation(); e.preventDefault(); };
  window.addEventListener("click", stop, { capture: true, once: true });
  setTimeout(() => window.removeEventListener("click", stop, { capture: true }), 80);
}

// Horizontal drag tracking. `dir` is -1 for "drag left to open", +1 for "drag right to close".
// Moves and the release are followed on the window: once the receipt panel slides in under the
// pointer, events would otherwise go to the panel and the drag would never see the release.
function trackHorizontalDrag(target, { dir, canStart, onStart, onMove, onEnd }) {
  target.addEventListener("pointerdown", (down) => {
    if (down.button > 0 || !canStart(down)) return;
    const st = { x: down.clientX, y: down.clientY, id: down.pointerId, dragging: false };
    const stop = () => {
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", end, true);
      window.removeEventListener("pointercancel", end, true);
    };
    const move = (e) => {
      if (e.pointerId !== st.id) return;
      const dx = e.clientX - st.x, dy = e.clientY - st.y;
      if (!st.dragging) {
        if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) return stop(); // vertical scroll
        if (dx * dir < 10 || Math.abs(dx) < Math.abs(dy) * 1.3) return;
        st.dragging = true;
        onStart(down);
        try { target.setPointerCapture(st.id); } catch {}
      }
      onMove(dx);
    };
    const end = (e) => {
      if (e.pointerId !== st.id) return;
      stop();
      if (!st.dragging) return;
      swallowNextClick();
      onEnd(e.type === "pointercancel" ? 0 : e.clientX - st.x);
    };
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", end, true);
    window.addEventListener("pointercancel", end, true);
  });
}

const itemsPanel = createReceiptPanel({
  wrap: $("#itemsWrap"), el: $("#itemsPanel"), area: $("#itemsArea"), kind: "items", closeLabel: "‹ Items" });
const billPanel = createReceiptPanel({
  wrap: $("#billWrap"), el: $("#billPanel"), area: $("#billArea"), kind: "bill", closeLabel: "‹ Bill" });
const panels = [itemsPanel, billPanel];

window.addEventListener("keydown", (e) => { if (e.key === "Escape") panels.forEach((P) => P.open && P.close()); });
window.addEventListener("resize", () => panels.forEach((P) => P.open && P.layout()));

function renderItems() {
  const area = $("#itemsArea");
  if (!bill.items.length) {
    area.replaceChildren(h("div", { class: "empty" },
      h("p", {}, "Scan a receipt or enter items by hand."),
      h("label", { class: "btn primary" }, "Scan receipt",
        h("input", { type: "file", class: "vh scan-input", accept: "image/*,.heic,.heif,application/pdf", multiple: true, onchange: onScanInput })),
      h("button", { class: "btn ghost", onclick: addItem }, "Add item manually")));
    $("#itemsCount").textContent = "";
    return;
  }
  const hasCrops = bill.items.some((it) => it.box && images[it.box.image]);
  area.replaceChildren(
    hasCrops ? h("p", { class: "hint", style: "margin:0 0 8px" }, "Swipe an item left to see it on the receipt.") : "",
    h("div", { class: "items" + (bill.people.length >= 4 ? " compact" : "") }, bill.items.map(itemRow)),
    h("div", { class: "list-actions" }, h("button", { class: "btn", onclick: addItem }, "+ Add item")));
  $("#itemsCount").replaceChildren(`${bill.items.length} item${bill.items.length > 1 ? "s" : ""}`,
    hasCrops ? h("button", { class: "btn small ghost", style: "margin-left:6px", onclick: itemsPanel.toggle }, "Receipt ⇆") : "");
  if (itemsPanel.open && !itemsPanel.layout()) itemsPanel.hideNow();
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
    h("div", { class: "sheet-grip", tabIndex: -1, autofocus: true }),
    h("form", { method: "dialog", class: "sheet-body" },
      h("h3", {}, isNew ? "New item" : "Edit item"),
      cropEl(item.box),
      h("div", { class: "fieldset" }, h("label", {}, "Name"), nameInput),
      h("div", { class: "two" },
        h("div", { class: "fieldset" }, h("label", {}, "Line price"), priceInput),
        h("div", { class: "fieldset" }, h("label", {}, "Qty"), qtyInput)),
      bill.people.length ? h("div", { class: "fieldset" },
        h("label", {}, "Shares — set different numbers for an uneven split"),
        shareRows) : null,
      h("div", { class: "sheet-actions" },
        canSplitQty ? h("button", { type: "button", class: "btn", onclick: () => { splitByQty(item); dlg.close(); } }, `Split into ${qty} rows`) : null,
        isNew ? null : h("button", { type: "button", class: "btn", onclick: () => { moveItemToFees(item); dlg.close(); } }, "Move to fees"),
        h("button", { type: "button", class: "btn danger", onclick: () => {
          bill.items = bill.items.filter((i) => i.id !== item.id); save(); render(); dlg.close();
        } }, "Delete")),
      h("button", { class: "btn primary", value: "done" }, "Done")));

  dlg.onclose = () => {
    // drop untouched new rows
    if (isNew && !item.name && !isFinite(num(item.price))) { bill.items = bill.items.filter((i) => i.id !== item.id); save(); render(); }
  };
  showSheet(dlg);
}

function splitByQty(item) {
  const qty = num(item.qty);
  const price = num(item.price);
  const unitCents = Math.round((price * 100) / qty);
  const rows = Array.from({ length: qty }, (_, i) => ({
    id: uid(), name: item.name, qty: 1,
    // last row absorbs rounding so the total is unchanged
    price: i < qty - 1 ? unitCents / 100 : Math.round(price * 100 - unitCents * (qty - 1)) / 100,
    shares: {}, box: item.box,
  }));
  const idx = bill.items.indexOf(item);
  bill.items.splice(idx, 1, ...rows);
  save(); render();
}

// ---------- fees & receipt amounts ----------
function moveItemToFees(item) {
  bill.items = bill.items.filter((i) => i.id !== item.id);
  bill.fees.push({ id: uid(), name: item.name, amount: item.price, box: item.box ?? null });
  save(); render();
  toast(`Moved "${item.name || "item"}" to fees`);
}

function moveFeeToItems(fee) {
  bill.fees = bill.fees.filter((f) => f.id !== fee.id);
  bill.items.push({ id: uid(), name: fee.name, qty: 1, price: fee.amount, shares: {}, box: fee.box ?? null });
  save(); render();
  toast(`Moved "${fee.name || "fee"}" to items`);
}

function addFee() {
  const fee = { id: uid(), name: "", amount: "", box: null };
  bill.fees.push(fee);
  save(); renderResults();
  openFeeSheet(fee.id, true);
}

function sheetShell(title, ...body) {
  return [
    h("div", { class: "sheet-grip", tabIndex: -1, autofocus: true }),
    h("form", { method: "dialog", class: "sheet-body" }, h("h3", {}, title), ...body,
      h("button", { class: "btn primary", value: "done" }, "Done")),
  ];
}

function openFeeSheet(id, isNew = false) {
  const dlg = $("#itemSheet");
  const fee = bill.fees.find((f) => f.id === id);
  if (!fee) return;
  const commit = () => { save(); renderResults(); };
  const nameInput = h("input", { class: "field", value: fee.name, placeholder: "e.g. Service charge", enterkeyhint: "next",
    oninput: (e) => { fee.name = e.target.value; commit(); },
    onkeydown: (e) => { if (e.key === "Enter") { e.preventDefault(); amountInput.focus(); } } });
  const amountInput = h("input", { class: "field", value: fee.amount === "" ? "" : String(fee.amount), placeholder: "0.00",
    inputmode: "decimal", enterkeyhint: "done", oninput: (e) => { fee.amount = e.target.value; commit(); } });
  dlg.replaceChildren(...sheetShell(isNew ? "New fee" : "Edit fee",
    cropEl(fee.box),
    h("p", { class: "hint" }, "Fees are part of the subtotal and get spread proportionally, like tax. If someone ordered this, move it to items."),
    h("div", { class: "fieldset" }, h("label", {}, "Name"), nameInput),
    h("div", { class: "fieldset" }, h("label", {}, "Amount"), amountInput),
    h("div", { class: "sheet-actions" },
      isNew ? null : h("button", { type: "button", class: "btn", onclick: () => { moveFeeToItems(fee); dlg.close(); } }, "Move to items"),
      h("button", { type: "button", class: "btn danger", onclick: () => {
        bill.fees = bill.fees.filter((f) => f.id !== fee.id); save(); render(); dlg.close();
      } }, "Delete"))));
  dlg.onclose = () => {
    if (isNew && !fee.name && !isFinite(num(fee.amount))) { bill.fees = bill.fees.filter((f) => f.id !== fee.id); save(); renderResults(); }
  };
  showSheet(dlg);
}

const AMOUNT_FIELDS = {
  subtotal: { title: "Receipt subtotal", field: "receiptSubtotal", box: "subtotalBox",
    hint: "Items plus fees should add up to this." },
  total: { title: "Receipt total", field: "receiptTotal", box: "totalBox",
    hint: "The total printed on the receipt. It's used as the amount paid until you enter what you actually paid." },
};

function openAmountSheet(which) {
  const dlg = $("#itemSheet");
  const f = AMOUNT_FIELDS[which];
  const input = h("input", { class: "field", value: bill[f.field] ?? "", placeholder: "0.00", inputmode: "decimal",
    enterkeyhint: "done", oninput: (e) => { bill[f.field] = e.target.value; save(); renderResults(); } });
  dlg.replaceChildren(...sheetShell(f.title,
    cropEl(bill[f.box]),
    h("p", { class: "hint" }, f.hint),
    h("div", { class: "fieldset" }, h("label", {}, "Amount"), input)));
  dlg.onclose = null;
  showSheet(dlg);
}

// ---------- results ----------
function renderResults() {
  const r = compute();
  const rc = receiptCur(), pc = paidCur();

  // sanity check card
  const subtotal = num(bill.receiptSubtotal);
  const fees = bill.fees || [];
  const feesSum = fees.reduce((a, f) => a + (num(f.amount) || 0), 0);
  const diff = isFinite(subtotal) ? r.itemsSum + feesSum - subtotal : NaN;
  const matches = isFinite(diff) && Math.abs(diff) < 0.005;
  const receiptTotal = num(bill.receiptTotal);
  // Rows that came from the receipt can be tapped to edit and swiped to see them on the receipt.
  const editRow = (key, label, value, onclick) => h("button", { class: "row edit", "data-key": key, onclick },
    h("span", { class: "label" }, label),
    h("span", { class: "val" + (isFinite(value) ? "" : " empty") }, isFinite(value) ? fmt(value, rc) : "Add"));
  $("#checkCard").replaceChildren(...[
    h("div", { class: "row" }, h("span", { class: "label" }, "Items total"), h("span", { class: "val" }, fmt(r.itemsSum, rc))),
    ...fees.map((f) => editRow("fee:" + f.id, `+ ${f.name || "Fee"}`, num(f.amount), () => openFeeSheet(f.id))),
    editRow("subtotal", "Receipt subtotal", subtotal, () => openAmountSheet("subtotal")),
    isFinite(diff) && !matches ? h("p", { class: "hint status-warn mismatch" },
      `Items and fees add up to ${fmt(r.itemsSum + feesSum, rc)}, ${fmt(Math.abs(diff), rc)} `
      + `${diff < 0 ? "less" : "more"} than the subtotal. Look for a missed or misread line.`) : null,
    fees.length ? h("p", { class: "hint", style: "margin:6px 0 0" },
      `${fees.length > 1 ? "Fees are" : "This fee is"} spread proportionally through the multiplier, like tax.`) : null,
    editRow("total", "Receipt total", receiptTotal, () => openAmountSheet("total")),
    r.unassigned !== 0 || r.unassignedCount ? h("div", { class: "row" },
      h("span", { class: "label" }, `Unassigned (${r.unassignedCount})`),
      h("span", { class: "val status-warn" }, fmt(r.unassigned, rc))) : null,
    isFinite(r.ratio) ? h("div", { class: "row" },
      h("span", { class: "label" }, "Multiplier (tax, tip, fees, FX)"),
      h("span", { class: "val" }, `×${r.ratio.toFixed(4)}`)) : null,
  ].filter(Boolean));
  $("#billAside").replaceChildren(billPanel.available()
    ? h("button", { class: "btn small ghost", onclick: billPanel.toggle }, "Receipt ⇆") : "");
  if (billPanel.open && !billPanel.layout()) billPanel.hideNow();

  // paid hint + tip shortcuts
  const paidEl = $("#paid");
  paidEl.placeholder = isFinite(r.paid) ? r.paid.toFixed(decimals(pc)) : "0.00";
  $("#paidHint").textContent = r.paidSource === "entered"
    ? (bill.paidCurrency && bill.currency && bill.paidCurrency.toUpperCase() !== bill.currency.toUpperCase()
      ? `Receipt in ${bill.currency.toUpperCase()}, paid in ${bill.paidCurrency.toUpperCase()} — the multiplier handles conversion.`
      : "Include tax, tip, and fees: whatever actually left your account.")
    : `Using the ${r.paidSource}. Enter what you actually paid (with tip), in any currency.`;
  const total = receiptTotal;
  const base = isFinite(subtotal) ? subtotal : r.itemsSum;
  const sameCur = !bill.paidCurrency || !bill.currency || bill.paidCurrency.toUpperCase() === bill.currency.toUpperCase();
  const hasTip = isFinite(num(bill.receiptTip)) && num(bill.receiptTip) > 0;
  $("#tips").replaceChildren(...(isFinite(total) && sameCur && !hasTip ? [h("span", { class: "hint" }, "Add tip"), ...[15, 18, 20, 22].map((pct) =>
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
  $("#barSplit").hidden = !(r.unassignedCount && bill.people.length);
  $("#barStatus").replaceChildren(
    !bill.items.length ? h("span", {}, "No items yet")
      : r.unassignedCount ? h("span", { class: "status-warn" }, h("b", {}, fmt(r.unassigned, rc)), `${r.unassignedCount} unassigned`)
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
// Phone photos are huge; downscale on-device so uploads are fast on cellular and fit request limits.
const MAX_EDGE = 2400, MAX_PIXELS = 3_000_000;
// The hosted scan endpoint (a Lambda function URL) rejects request bodies over 6 MB.
const MAX_UPLOAD = 5_500_000;

async function fileToPart(file, maxPixels = MAX_PIXELS) {
  if (file.type === "application/pdf") return { media_type: "application/pdf", data: await toBase64(file) };
  let bmp;
  try { bmp = await createImageBitmap(file, { imageOrientation: "from-image" }); }
  catch {
    // Most browsers other than Safari can't decode iPhone HEIC photos natively.
    const looksHeic = /image\/hei[cf]/.test(file.type) || /\.hei[cf]$/i.test(file.name || "");
    if (!looksHeic) throw new Error(`Can't read ${file.name || "that image"}. Try a JPEG or PNG.`);
    try {
      const { heicTo } = await import(HEIC_URL);
      const jpeg = await heicTo({ blob: file, type: "image/jpeg", quality: 0.92 });
      bmp = await createImageBitmap(jpeg);
    } catch (err) {
      console.error(err);
      throw new Error(`Couldn't convert ${file.name || "that HEIC photo"}. Try exporting it as JPEG.`);
    }
  }
  let scale = Math.min(1, MAX_EDGE / Math.max(bmp.width, bmp.height));
  scale = Math.min(scale, Math.sqrt(maxPixels / (bmp.width * bmp.height)));
  const w = Math.round(bmp.width * scale), hgt = Math.round(bmp.height * scale);
  const canvas = document.createElement("canvas");
  canvas.width = w; canvas.height = hgt;
  canvas.getContext("2d").drawImage(bmp, 0, 0, w, hgt);
  bmp.close?.();
  const blob = await new Promise((res) => canvas.toBlob(res, "image/jpeg", 0.85));
  return { media_type: "image/jpeg", data: await toBase64(blob), w, h: hgt };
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
  if (bill.items.length && !confirm("Replace the current items with this receipt?")) return;

  let token = "";
  if (GOOGLE_CLIENT_ID) {
    try { token = signedIn() ? auth.token : await signIn(); }
    catch (err) {
      if (err.name !== "AbortError") alert(err.message);
      return;
    }
  }

  const overlay = $("#scanning"), preview = $("#scanPreview");
  const firstImage = files.find((f) => /^image\/(jpeg|png|gif|webp)$/.test(f.type));
  if (firstImage) { preview.src = URL.createObjectURL(firstImage); preview.hidden = false; } else preview.hidden = true;
  overlay.hidden = false;
  scanAbort = new AbortController();

  try {
    // Several photos can add up to more than the endpoint accepts; shrink them until they fit.
    let parts, body, pixels = MAX_PIXELS;
    for (let attempt = 0; ; attempt++) {
      parts = await Promise.all(files.map((f) => fileToPart(f, pixels)));
      body = JSON.stringify({ files: parts.map(({ media_type, data }) => ({ media_type, data })) });
      if (body.length <= MAX_UPLOAD) break;
      if (attempt === 2 || !parts.some((p) => p.w)) throw new Error("Those files are too large to send together. Try fewer photos or a smaller PDF.");
      pixels = Math.floor(pixels * (MAX_UPLOAD / body.length) * 0.9);
    }
    let res;
    try {
      const headers = { "Content-Type": "application/json" };
      if (token) headers.Authorization = `Bearer ${token}`;
      res = await fetch(SCAN_ENDPOINT, {
        method: "POST",
        headers,
        body,
        signal: scanAbort.signal,
      });
    } catch (err) {
      if (err.name === "AbortError") throw err;
      throw new Error("Couldn't reach the scan server. Check your connection.");
    }
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) setAuth(null);  // sign in again next time
    if (!res.ok) throw new Error(data.error || `Scan failed (${res.status}).`);
    applyScan(data, parts);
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

function validBox(b) {
  if (!b || !Number.isInteger(b.image) || !images[b.image]) return null;
  const ok = (v) => Number.isFinite(v) && v >= 0 && v <= 1000;
  if (![b.x0, b.y0, b.x1, b.y1].every(ok) || b.x1 <= b.x0 || b.y1 <= b.y0) return null;
  return { image: b.image, x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 };
}

function applyScan(data, parts) {
  const round = (v) => (typeof v === "number" ? Math.round(v * 100) / 100 : "");
  setImages(parts.map((p) => (p.media_type.startsWith("image/")
    ? { src: `data:${p.media_type};base64,${p.data}`, w: p.w, h: p.h } : null)));
  bill.items = (data.items || []).map((it) => ({
    id: uid(), name: it.name || "", qty: it.quantity || 1, price: round(it.price), shares: {}, box: validBox(it.box),
  }));
  bill.merchant = data.merchant || "";
  bill.currency = validCurrency(data.currency) || "";
  bill.fees = (data.fees || []).map((f) => ({ id: uid(), name: f.name || "Fee", amount: round(f.amount), box: validBox(f.box) }));
  bill.subtotalBox = validBox(data.subtotal_box);
  bill.totalBox = validBox(data.total_box);
  bill.receiptSubtotal = data.subtotal != null ? String(round(data.subtotal)) : "";
  bill.receiptTip = data.tip != null ? String(round(data.tip)) : "";
  bill.receiptTotal = data.total != null ? String(round(data.total)) : "";
  bill.paid = "";
  bill.notes = data.notes || "";
  $("#paid").value = "";
  save(); render();
  toast(`Found ${bill.items.length} item${bill.items.length === 1 ? "" : "s"}`);
  if (!bill.people.length) $("#personInput").focus();
}

// ---------- Google sign-in ----------
function setAuth(token) {
  if (!token) { auth = null; store.del(AUTH_KEY); return; }
  const b64 = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
  const claims = JSON.parse(atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, "=")));
  auth = { token, email: claims.email || "", exp: claims.exp || 0 };
  store.set(AUTH_KEY, auth);
}

// Valid for at least a few more minutes (a scan can take a while).
const signedIn = () => !!auth && auth.exp * 1000 > Date.now() + 5 * 60_000;

let gis, onCredential;
function loadGoogle() {
  gis ??= new Promise((resolve, reject) => {
    const s = h("script", { src: GIS_URL, async: true });
    s.onload = () => {
      const id = window.google.accounts.id;
      id.initialize({ client_id: GOOGLE_CLIENT_ID, auto_select: true, callback: (r) => onCredential?.(r.credential) });
      resolve(id);
    };
    s.onerror = () => { gis = null; s.remove(); reject(new Error("Couldn't load Google sign-in. Check your connection.")); };
    document.head.append(s);
  });
  return gis;
}

// Shows the sign-in sheet; resolves with an ID token, or rejects (AbortError) if dismissed.
async function signIn() {
  const id = await loadGoogle();
  const dlg = $("#signInSheet");
  return new Promise((resolve, reject) => {
    const button = h("div", { class: "gsi-button" });
    onCredential = (token) => {
      setAuth(token);
      onCredential = null;
      resolve(token);
      dlg.close();
    };
    dlg.onclose = () => {
      if (onCredential) { onCredential = null; reject(new DOMException("Sign-in cancelled", "AbortError")); }
    };
    dlg.replaceChildren(
      h("div", { class: "sheet-grip", tabIndex: -1, autofocus: true }),
      h("form", { method: "dialog", class: "sheet-body" },
        h("h3", {}, "Sign in to scan"),
        h("p", { class: "hint" }, "Scanning reads the receipt with Claude, so it's open to people Split's owner "
          + "has added. You only need to do this once on this device. Splitting by hand works without signing in."),
        button,
        h("button", { class: "btn", value: "cancel" }, "Not now")));
    showSheet(dlg);
    id.renderButton(button, { theme: "outline", size: "large", shape: "pill", text: "continue_with",
      width: Math.min(360, button.clientWidth || 300) });
  });
}

async function signOut() {
  setAuth(null);
  try { (await loadGoogle()).disableAutoSelect(); } catch {}
}

// ---------- settings ----------
function openSettings() {
  const dlg = $("#settingsSheet");
  dlg.replaceChildren(
    h("div", { class: "sheet-grip", tabIndex: -1, autofocus: true }),
    h("form", { method: "dialog", class: "sheet-body" },
      h("h3", {}, "Settings"),
      h("div", { class: "fieldset" },
        h("label", {}, "Receipt currency"),
        h("input", { class: "field", value: bill.currency, maxlength: 3, placeholder: "e.g. USD", autocapitalize: "characters",
          oninput: (e) => { bill.currency = e.target.value.toUpperCase(); save(); render(); } })),
      !!GOOGLE_CLIENT_ID && auth ? h("div", { class: "fieldset" },
        h("label", {}, "Scanning"),
        h("div", { class: "signed-in" },
          h("span", {}, `Signed in as ${auth.email}`),
          h("button", { type: "button", class: "btn", onclick: async () => { await signOut(); openSettings(); } }, "Sign out"))) : null,
      h("div", { class: "sheet-actions" },
        h("button", { type: "button", class: "btn danger", onclick: () => {
          if (!confirm("Forget saved people suggestions?")) return;
          recent = []; store.set(RECENT_KEY, recent); render();
        } }, "Clear name history")),
      h("button", { class: "btn primary", value: "done" }, "Done")));
  showSheet(dlg);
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
  if ((bill.items.length || bill.people.length) && !confirm("Start a new receipt? This clears people, items, and totals.")) return;
  bill = blankBill();
  setImages([]);
  panels.forEach((P) => P.hideNow());
  $("#paid").value = ""; $("#paidCur").value = "";
  save(); render(); window.scrollTo({ top: 0, behavior: "smooth" });
});
$("#paid").addEventListener("input", (e) => { bill.paid = e.target.value; save(); renderResults(); });
$("#paidCur").addEventListener("input", (e) => { bill.paidCurrency = e.target.value.toUpperCase(); save(); renderResults(); });
$("#barSplit").addEventListener("click", splitRestEvenly);
$("#addFee").addEventListener("click", addFee);
$("#barBtn").addEventListener("click", () => $("#results").scrollIntoView({ behavior: "smooth" }));

// ---------- bottom sheets ----------
function showSheet(dlg) {
  dlg.style.transform = dlg.style.transition = "";
  document.documentElement.classList.add("sheet-open");
  dlg.showModal(); // focuses the grip (autofocus), so no keyboard until a field is tapped
  dlg.scrollTop = 0;
}

// Drag a sheet down to dismiss it (only when its content is scrolled to the top, so it can
// still scroll normally). The sheet follows the finger and closes past a threshold or on a flick.
function enableSwipeToDismiss(dlg) {
  let st = null;
  dlg.addEventListener("touchstart", (e) => {
    if (e.touches.length !== 1) { st = null; return; }
    const t = e.touches[0];
    st = { x: t.clientX, y: t.clientY, dragging: false, atTop: dlg.scrollTop <= 0, last: [{ y: t.clientY, t: e.timeStamp }] };
  }, { passive: true });
  dlg.addEventListener("touchmove", (e) => {
    if (!st) return;
    const t = e.touches[0], dx = t.clientX - st.x, dy = t.clientY - st.y;
    if (!st.dragging) {
      if (st.atTop && dy > 6 && dy > Math.abs(dx)) {
        st.dragging = true;
        st.y = t.clientY; // start following from here so the sheet doesn't jump
        dlg.style.transition = "none";
        if (document.activeElement instanceof HTMLInputElement) document.activeElement.blur();
      } else if (Math.abs(dx) > 6 || Math.abs(dy) > 6) { st = null; return; }
      else return;
    }
    e.preventDefault(); // don't scroll anything while dragging the sheet
    dlg.style.transform = `translateY(${Math.max(0, t.clientY - st.y)}px)`;
    st.last.push({ y: t.clientY, t: e.timeStamp });
    if (st.last.length > 5) st.last.shift();
  }, { passive: false });
  const end = (e) => {
    if (!st) return;
    const s = st; st = null;
    if (!s.dragging) return;
    const y = e.changedTouches[0]?.clientY ?? s.y;
    const dy = y - s.y;
    const first = s.last[0], v = (y - first.y) / Math.max(1, e.timeStamp - first.t); // px/ms
    dlg.style.transition = "transform .2s ease-out";
    if (e.type !== "touchcancel" && (dy > Math.min(140, dlg.offsetHeight * 0.3) || (v > 0.5 && dy > 20))) {
      dlg.style.transform = "translateY(100%)";
      setTimeout(() => dlg.close(), 190);
    } else {
      dlg.style.transform = "";
    }
  };
  dlg.addEventListener("touchend", end);
  dlg.addEventListener("touchcancel", end);
}

document.querySelectorAll("dialog.sheet").forEach((d) => {
  d.addEventListener("click", (e) => { if (e.target === d) d.close(); }); // tap the backdrop to close
  d.addEventListener("close", () => {
    d.style.transform = d.style.transition = "";
    if (!document.querySelector("dialog[open]")) document.documentElement.classList.remove("sheet-open");
  });
  enableSwipeToDismiss(d);
});

$("#paid").value = bill.paid || "";
$("#paidCur").value = bill.paidCurrency || "";
render();
