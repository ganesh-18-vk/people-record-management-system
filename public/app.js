const MIN_PASSWORD_LENGTH = 6;
const MAX_PEOPLE = 10;
const ROOMS_BY_FLOOR = [
  { floor: "First Floor", rooms: Array.from({ length: 10 }, (_, i) => String(101 + i)) },
  { floor: "Second Floor", rooms: Array.from({ length: 10 }, (_, i) => String(201 + i)) },
];
const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];

const state = {
  user: null,
  needsSetup: false,
};

let activePopover = null;
let activePickerInput = null;

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatRecordId(id) {
  return String(id).padStart(5, "0");
}

function formatIsoDisplay(isoMin) {
  if (!isoMin) return "—";
  const m = String(isoMin).match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!m) return String(isoMin);
  const [, y, mo, d, hStr, mn] = m;
  const h = Number(hStr);
  const ap = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 || 12;
  return `${d} ${MONTHS_SHORT[Number(mo) - 1]} ${y}, ${String(h12).padStart(2, "0")}:${mn} ${ap}`;
}

function formatInputFromIso(isoMin) {
  if (!isoMin) return "";
  const m = String(isoMin).match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!m) return String(isoMin);
  const [, y, mo, d, hStr, mn] = m;
  const h = Number(hStr);
  const ap = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 || 12;
  return `${d}-${mo}-${y} ${String(h12).padStart(2, "0")}:${mn} ${ap}`;
}

function formatTimestamp(ts) {
  if (!ts) return "—";
  const dt = new Date(ts);
  if (Number.isNaN(dt.getTime())) return String(ts);
  return dt.toLocaleString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
}

function parseDateTimeInput(raw) {
  if (!raw) return null;
  const s = raw.trim().replace(/\s+/g, " ");
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[T ](\d{1,2}):(\d{2})$/);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  m = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})(?:\s+(\d{1,2}):(\d{2})(?:\s*(AM|PM))?)?$/i);
  if (m) {
    let hr = m[4] ? +m[4] : 0;
    const mn = m[5] ? +m[5] : 0;
    if (m[6]) {
      const ap = m[6].toUpperCase();
      if (ap === "PM" && hr < 12) hr += 12;
      if (ap === "AM" && hr === 12) hr = 0;
    }
    return new Date(+m[3], +m[2] - 1, +m[1], hr, mn);
  }
  return null;
}

function toIsoMinute(dt) {
  if (!dt || Number.isNaN(dt.getTime())) return null;
  const p = (n) => String(n).padStart(2, "0");
  return `${dt.getFullYear()}-${p(dt.getMonth() + 1)}-${p(dt.getDate())}T${p(dt.getHours())}:${p(dt.getMinutes())}`;
}

function formatPickerValue(dt) {
  const p = (n) => String(n).padStart(2, "0");
  const h = dt.getHours();
  const ap = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 || 12;
  return `${p(dt.getDate())}-${p(dt.getMonth() + 1)}-${dt.getFullYear()} ${p(h12)}:${p(dt.getMinutes())} ${ap}`;
}

function overlaps(aStart, aEnd, bStart, bEnd) {
  const aBeforeBEnd = !aStart || !bEnd || aStart < bEnd;
  const bBeforeAEnd = !bStart || !aEnd || bStart < aEnd;
  return aBeforeBEnd && bBeforeAEnd;
}

function closePopover() {
  if (activePopover && activePopover.parentNode) {
    activePopover.parentNode.removeChild(activePopover);
  }
  activePopover = null;
  activePickerInput = null;
}

document.addEventListener("click", (e) => {
  if (activePopover && !activePopover.contains(e.target) && e.target !== activePickerInput) {
    closePopover();
  }
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closePopover();
});

function showFlash(message, category = "info") {
  const area = document.getElementById("flash-area");
  if (!message) {
    area.innerHTML = "";
    return;
  }
  area.innerHTML = `<div class="flash ${esc(category)}" role="alert">${esc(message)}</div>`;
}

async function apiFetch(url, options = {}) {
  const res = await fetch(url, { credentials: "same-origin", ...options });
  let data = null;
  const ctype = res.headers.get("content-type") || "";
  if (ctype.includes("application/json")) {
    data = await res.json();
  }
  if (!res.ok) {
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function renderHeader() {
  const header = document.getElementById("app-header");
  if (!state.user) {
    header.innerHTML = `<a class="brand" href="/" data-link>▦ People Record Management</a>`;
    return;
  }
  header.innerHTML = `
    <a class="brand" href="/" data-link>▦ People Record Management</a>
    <nav class="nav">
      <a class="nav-link" href="/" data-link>Dashboard</a>
      <a class="nav-link" href="/people/new" data-link>Add record</a>
      ${state.user.isAdmin ? `<a class="nav-link" href="/users" data-link>Users</a>` : ""}
      <span class="user-badge">${esc(state.user.username)}${state.user.isAdmin ? " (Admin)" : ""}</span>
      <button type="button" class="btn secondary small" id="signout-btn">Sign out</button>
    </nav>
  `;
  document.getElementById("signout-btn")?.addEventListener("click", async () => {
    try {
      await apiFetch("/api/logout", { method: "POST" });
    } catch {
      // Ignore
    }
    state.user = null;
    navigate("/login", { flash: null });
  });
}

function navigate(path, { replace = false, flash = undefined } = {}) {
  closePopover();
  if (flash !== undefined) {
    if (flash === null) showFlash("");
    else showFlash(flash.message, flash.category);
  }
  if (replace) history.replaceState({}, "", path);
  else history.pushState({}, "", path);
  route();
}

document.addEventListener("click", (e) => {
  const link = e.target.closest("a[data-link]");
  if (!link) return;
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || link.target === "_blank") return;
  e.preventDefault();
  navigate(link.getAttribute("href"), { flash: null });
});

window.addEventListener("popstate", () => {
  closePopover();
  route();
});

async function refreshSession() {
  const data = await apiFetch("/api/me");
  state.needsSetup = Boolean(data.needsSetup);
  state.user = data.user || null;
  renderHeader();
}

async function route() {
  const path = window.location.pathname;
  const search = new URLSearchParams(window.location.search);

  try {
    await refreshSession();
  } catch (err) {
    document.getElementById("app").innerHTML = `<div class="panel"><p class="muted">${esc(err.message)}</p></div>`;
    return;
  }

  if (state.needsSetup) {
    if (path !== "/setup") {
      history.replaceState({}, "", "/setup");
    }
    return renderSetup();
  }

  if (!state.user) {
    if (path !== "/login") {
      history.replaceState({}, "", "/login");
    }
    return renderLogin();
  }

  if (path === "/login" || path === "/setup") {
    history.replaceState({}, "", "/");
    return renderDashboard("");
  }
  if (path === "/") {
    return renderDashboard(search.get("q") || "");
  }
  if (path === "/people/new") {
    return renderPersonForm(null);
  }
  if (path === "/users") {
    if (!state.user.isAdmin) {
      showFlash("You do not have permission to access that page.", "error");
      history.replaceState({}, "", "/");
      return renderDashboard("");
    }
    return renderUsers();
  }
  const editMatch = path.match(/^\/people\/(\d+)\/edit$/);
  if (editMatch) {
    return renderPersonForm(Number(editMatch[1]));
  }
  const detailMatch = path.match(/^\/people\/(\d+)$/);
  if (detailMatch) {
    return renderDetail(Number(detailMatch[1]));
  }
  history.replaceState({}, "", "/");
  return renderDashboard("");
}

function renderSetup() {
  document.title = "Initial Setup · People Record Management";
  document.getElementById("app").innerHTML = `
    <div class="panel auth-box">
      <h1>Initial setup</h1>
      <p class="muted">No user accounts exist yet. Create the first administrator account to start using the People Record Management System.</p>
      <form id="setup-form">
        <label for="username">Admin username</label>
        <input id="username" name="username" required autocomplete="username" maxlength="80" autofocus>
        <label for="password">Password (minimum ${MIN_PASSWORD_LENGTH} characters)</label>
        <input id="password" type="password" name="password" required minlength="${MIN_PASSWORD_LENGTH}" autocomplete="new-password">
        <label for="confirm_password">Confirm password</label>
        <input id="confirm_password" type="password" name="confirm_password" required minlength="${MIN_PASSWORD_LENGTH}" autocomplete="new-password">
        <div style="margin-top:20px">
          <button class="btn" style="width:100%" type="submit">Create administrator &amp; sign in</button>
        </div>
      </form>
    </div>
  `;
  document.getElementById("setup-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const btn = form.querySelector("button[type=submit]");
    btn.disabled = true;
    try {
      const res = await apiFetch("/api/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: form.username.value.trim(),
          password: form.password.value,
          confirm_password: form.confirm_password.value,
        }),
      });
      state.user = res.user;
      state.needsSetup = false;
      renderHeader();
      navigate("/", { flash: { message: res.message, category: "success" } });
    } catch (err) {
      showFlash(err.message, "error");
      btn.disabled = false;
    }
  });
}

function renderLogin() {
  document.title = "Sign in · People Record Management";
  document.getElementById("app").innerHTML = `
    <div class="panel auth-box">
      <h1>Welcome back</h1>
      <p class="muted">Sign in to access the shared people database.</p>
      <form id="login-form">
        <label for="username">Username</label>
        <input id="username" name="username" required autocomplete="username" autofocus>
        <label for="password">Password</label>
        <input id="password" type="password" name="password" required autocomplete="current-password">
        <div style="margin-top:20px">
          <button class="btn" style="width:100%" type="submit">Sign in</button>
        </div>
      </form>
    </div>
  `;
  document.getElementById("login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const btn = form.querySelector("button[type=submit]");
    btn.disabled = true;
    try {
      const res = await apiFetch("/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: form.username.value.trim(),
          password: form.password.value,
        }),
      });
      state.user = res.user;
      renderHeader();
      navigate("/", { flash: null });
    } catch (err) {
      showFlash(err.message, "error");
      btn.disabled = false;
    }
  });
}

async function renderDashboard(query) {
  document.title = "Dashboard · People Record Management";
  const app = document.getElementById("app");
  app.innerHTML = `<p class="muted">Loading records…</p>`;
  let data;
  try {
    data = await apiFetch(`/api/people${query ? `?q=${encodeURIComponent(query)}` : ""}`);
  } catch (err) {
    showFlash(err.message, "error");
    app.innerHTML = "";
    return;
  }

  const rowsHtml = data.people.length
    ? data.people
        .map((p) => {
          const roomHtml = p.roomNumber
            ? `Room ${esc(p.roomNumber)}${p.numPeople > 1 ? `<div class="muted" style="font-family:Inter,Segoe UI,Arial,sans-serif;font-size:12px">${p.numPeople} people</div>` : ""}`
            : p.numPeople > 1
            ? `—<div class="muted" style="font-family:Inter,Segoe UI,Arial,sans-serif;font-size:12px">${p.numPeople} people</div>`
            : "—";
          const payHtml =
            p.paymentMethod === "online"
              ? `<span class="pill ok">Online Payment</span>`
              : `<span class="pill">Cash</span>`;
          const last4 = p.aadhaarLast4List || [];
          const aadhaarHtml = last4.length
            ? `XXXX-XXXX-${esc(last4[0])}${last4.length > 1 ? ` <span class="muted" style="font-size:12px">(+${last4.length - 1})</span>` : ""}`
            : "—";
          return `
            <tr>
              <td class="mono">${formatRecordId(p.id)}</td>
              <td><strong>${esc(p.name)}</strong></td>
              <td>${esc(p.phone)}</td>
              <td class="mono">${roomHtml}</td>
              <td>${payHtml}</td>
              <td class="mono">${aadhaarHtml}</td>
              <td>${p.docCount}</td>
              <td>
                <div class="actions">
                  <a class="btn secondary small" href="/people/${p.id}" data-link>View</a>
                  <a class="btn secondary small" href="/people/${p.id}/edit" data-link>Edit</a>
                </div>
              </td>
            </tr>
          `;
        })
        .join("")
    : `<tr><td colspan="8" class="muted" style="text-align:center;padding:38px">${
        query
          ? `No records match “${esc(query)}”. <a href="/" data-link>Clear search</a>.`
          : `No records yet. Select “Add new record” to get started.`
      }</td></tr>`;

  app.innerHTML = `
    <h1>People Database</h1>
    <div class="muted">Manage records and their supporting documents in one place.</div>
    <div class="cards">
      <div class="card"><div class="muted">Total records</div><div class="metric">${data.total}</div></div>
      <div class="card"><div class="muted">Uploaded documents</div><div class="metric">${data.docs}</div></div>
      <div class="card"><div class="muted">Current view</div><div class="metric">${data.people.length}</div></div>
    </div>
    <div class="toolbar">
      <form class="search" id="search-form">
        <input name="q" value="${esc(query)}" placeholder="Search name, phone, room or Aadhaar last 4 digits..." aria-label="Search records">
        <button class="btn secondary" type="submit">Search</button>
        ${query ? `<a class="btn secondary" href="/" data-link>Clear</a>` : ""}
      </form>
      <a class="btn" href="/people/new" data-link>＋ Add new record</a>
      <a class="btn secondary" href="/api/export.csv">Export CSV / Excel</a>
    </div>
    <div class="tablewrap">
      <table>
        <thead>
          <tr>
            <th>ID</th>
            <th>Name</th>
            <th>Phone</th>
            <th>Room</th>
            <th>Payment</th>
            <th>Aadhaar</th>
            <th>Documents</th>
            <th>Action</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
    <p class="muted" style="font-size:12px">Showing up to 500 matching records. Use search to narrow the list.</p>
  `;

  document.getElementById("search-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const val = e.currentTarget.q.value.trim();
    navigate(val ? `/?q=${encodeURIComponent(val)}` : "/", { flash: null });
  });
}

function openCalendarPicker(input) {
  if (activePickerInput === input) {
    closePopover();
    return;
  }
  closePopover();
  activePickerInput = input;

  const now = new Date();
  const parsed = parseDateTimeInput(input.value);
  let viewYear = parsed ? parsed.getFullYear() : now.getFullYear();
  let viewMonth = parsed ? parsed.getMonth() : now.getMonth();
  let selDate = parsed ? new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate()) : null;
  const initH = parsed ? parsed.getHours() : now.getHours();
  const initAmPm = initH >= 12 ? "PM" : "AM";
  const initH12 = initH % 12 || 12;
  const initMin = parsed ? parsed.getMinutes() : now.getMinutes();

  const pop = document.createElement("div");
  pop.className = "dt-popover";
  pop.setAttribute("role", "dialog");
  pop.addEventListener("click", (e) => e.stopPropagation());

  const head = document.createElement("div");
  head.className = "dt-head";
  const prevBtn = document.createElement("button");
  prevBtn.type = "button";
  prevBtn.className = "dt-nav";
  prevBtn.textContent = "‹";
  const titleEl = document.createElement("strong");
  const nextBtn = document.createElement("button");
  nextBtn.type = "button";
  nextBtn.className = "dt-nav";
  nextBtn.textContent = "›";
  head.append(prevBtn, titleEl, nextBtn);
  pop.appendChild(head);

  const wk = document.createElement("div");
  wk.className = "dt-weekdays";
  WEEKDAYS.forEach((d) => {
    const sp = document.createElement("span");
    sp.textContent = d;
    wk.appendChild(sp);
  });
  pop.appendChild(wk);

  const daysGrid = document.createElement("div");
  daysGrid.className = "dt-days";
  pop.appendChild(daysGrid);

  const timeRow = document.createElement("div");
  timeRow.className = "dt-time";
  const hrSel = document.createElement("select");
  hrSel.setAttribute("aria-label", "Hour");
  for (let h = 1; h <= 12; h++) {
    const opt = document.createElement("option");
    opt.value = String(h);
    opt.textContent = String(h).padStart(2, "0");
    if (h === initH12) opt.selected = true;
    hrSel.appendChild(opt);
  }
  const minSel = document.createElement("select");
  minSel.setAttribute("aria-label", "Minute");
  for (let mn = 0; mn < 60; mn++) {
    const opt = document.createElement("option");
    opt.value = String(mn);
    opt.textContent = String(mn).padStart(2, "0");
    if (mn === initMin) opt.selected = true;
    minSel.appendChild(opt);
  }
  const apSel = document.createElement("select");
  apSel.setAttribute("aria-label", "AM or PM");
  ["AM", "PM"].forEach((ap) => {
    const opt = document.createElement("option");
    opt.value = ap;
    opt.textContent = ap;
    if (ap === initAmPm) opt.selected = true;
    apSel.appendChild(opt);
  });
  const colon = document.createElement("span");
  colon.textContent = ":";
  colon.style.fontWeight = "700";
  timeRow.append(hrSel, colon, minSel, apSel);
  pop.appendChild(timeRow);

  function applySelection(closeAfter) {
    if (!selDate) selDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    let hr24 = parseInt(hrSel.value, 10) % 12;
    if (apSel.value === "PM") hr24 += 12;
    const combined = new Date(selDate.getFullYear(), selDate.getMonth(), selDate.getDate(), hr24, parseInt(minSel.value, 10));
    input.value = formatPickerValue(combined);
    input.dispatchEvent(new Event("change", { bubbles: true }));
    if (closeAfter) closePopover();
  }

  function renderDays() {
    titleEl.textContent = `${MONTHS[viewMonth]} ${viewYear}`;
    daysGrid.innerHTML = "";
    const firstDay = new Date(viewYear, viewMonth, 1).getDay();
    const numDays = new Date(viewYear, viewMonth + 1, 0).getDate();
    for (let i = 0; i < firstDay; i++) {
      const empty = document.createElement("button");
      empty.type = "button";
      empty.className = "dt-day empty";
      empty.tabIndex = -1;
      daysGrid.appendChild(empty);
    }
    for (let day = 1; day <= numDays; day++) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "dt-day";
      btn.textContent = String(day);
      if (viewYear === now.getFullYear() && viewMonth === now.getMonth() && day === now.getDate()) {
        btn.classList.add("today");
      }
      if (selDate && viewYear === selDate.getFullYear() && viewMonth === selDate.getMonth() && day === selDate.getDate()) {
        btn.classList.add("selected");
      }
      btn.addEventListener("click", () => {
        selDate = new Date(viewYear, viewMonth, day);
        applySelection(false);
        renderDays();
      });
      daysGrid.appendChild(btn);
    }
  }

  prevBtn.addEventListener("click", () => {
    viewMonth--;
    if (viewMonth < 0) { viewMonth = 11; viewYear--; }
    renderDays();
  });
  nextBtn.addEventListener("click", () => {
    viewMonth++;
    if (viewMonth > 11) { viewMonth = 0; viewYear++; }
    renderDays();
  });
  hrSel.addEventListener("change", () => { if (selDate) applySelection(false); });
  minSel.addEventListener("change", () => { if (selDate) applySelection(false); });
  apSel.addEventListener("change", () => { if (selDate) applySelection(false); });

  const actions = document.createElement("div");
  actions.className = "dt-actions";
  const clearBtn = document.createElement("button");
  clearBtn.type = "button";
  clearBtn.className = "btn secondary small";
  clearBtn.textContent = "Clear";
  clearBtn.addEventListener("click", () => {
    input.value = "";
    input.dispatchEvent(new Event("change", { bubbles: true }));
    closePopover();
  });
  const setBtn = document.createElement("button");
  setBtn.type = "button";
  setBtn.className = "btn small";
  setBtn.textContent = "Set";
  setBtn.addEventListener("click", () => applySelection(true));
  actions.append(clearBtn, setBtn);
  pop.appendChild(actions);

  renderDays();
  input.parentNode.appendChild(pop);
  activePopover = pop;
}

const CAL_SVG = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect><line x1="16" y1="2" x2="16" y2="6"></line><line x1="8" y1="2" x2="8" y2="6"></line><line x1="3" y1="10" x2="21" y2="10"></line></svg>`;

async function renderPersonForm(personId) {
  const isEdit = personId !== null;
  document.title = `${isEdit ? "Edit" : "Add"} record · People Record Management`;
  const app = document.getElementById("app");
  app.innerHTML = `<p class="muted">Loading form…</p>`;

  let person = null;
  let bookingsData = { bookings: [] };
  try {
    const reqs = [apiFetch(`/api/room-bookings${isEdit ? `?excludeId=${personId}` : ""}`)];
    if (isEdit) reqs.push(apiFetch(`/api/people/${personId}`));
    const results = await Promise.all(reqs);
    bookingsData = results[0];
    person = isEdit ? results[1] : null;
  } catch (err) {
    showFlash(err.message, "error");
    app.innerHTML = "";
    return;
  }

  const numPeople = Math.max(1, person?.numPeople || 1);
  const paymentMethod = person?.paymentMethod === "online" ? "online" : "cash";
  const last4Map = {};
  const docCountMap = {};
  if (person) {
    for (const m of person.members || []) last4Map[m.slot] = m.last4;
    for (const d of person.documents || []) {
      const k = d.memberSlot || 1;
      docCountMap[k] = (docCountMap[k] || 0) + 1;
    }
  }
  const existingShotsCount = person?.paymentScreenshots?.length || 0;

  const roomOptionsHtml = ROOMS_BY_FLOOR.map(
    (g) => `
      <optgroup label="${esc(g.floor)}">
        ${g.rooms
          .map(
            (room) =>
              `<option value="${room}" ${person?.roomNumber === room ? "selected" : ""}>Room ${room}</option>`
          )
          .join("")}
      </optgroup>
    `
  ).join("");

  const peopleOptionsHtml = Array.from({ length: MAX_PEOPLE }, (_, i) => {
    const n = i + 1;
    return `<option value="${n}" ${numPeople === n ? "selected" : ""}>${n} ${n === 1 ? "person" : "people"}</option>`;
  }).join("");

  const memberSlotsHtml = Array.from({ length: MAX_PEOPLE }, (_, i) => {
    const slot = i + 1;
    const last4 = last4Map[slot];
    const dCount = docCountMap[slot] || 0;
    const hidden = slot > numPeople;
    return `
      <div class="grid member-card member-slot" data-slot="${slot}" style="${hidden ? "display:none" : ""}">
        <div class="full slot-heading" style="font-size:13px;font-weight:700;color:#172b4d;${numPeople === 1 ? "display:none" : ""}">
          Person ${slot}
        </div>
        <div>
          <label for="aadhaar_${slot}" style="margin-top:4px">Aadhaar number (optional)</label>
          <input id="aadhaar_${slot}" name="aadhaar_${slot}" inputmode="numeric" maxlength="14"
            placeholder="${last4 ? `Leave blank to keep existing (ending ${last4})` : "12 digits (spaces or hyphens allowed)"}"
            ${hidden ? "disabled" : ""}>
          <div class="filehint">Stored encrypted; only last 4 digits appear in the records table.</div>
        </div>
        <div>
          <label for="documents_${slot}" style="margin-top:4px">Supporting document(s)</label>
          <input id="documents_${slot}" type="file" name="documents_${slot}" multiple accept=".pdf,.png,.jpg,.jpeg"
            ${hidden ? "disabled" : ""}>
          <div class="filehint">${
            dCount ? `${dCount} document${dCount === 1 ? "" : "s"} already saved for Person ${slot}.` : "PDF, JPG or PNG."
          }</div>
        </div>
      </div>
    `;
  }).join("");

  app.innerHTML = `
    <h1>${isEdit ? "Edit record" : "Add new record"}</h1>
    <p class="muted">Fields marked * are required. Aadhaar numbers are encrypted before saving.</p>
    <div class="panel">
      <form id="person-form" enctype="multipart/form-data">
        <div class="grid">
          <div>
            <label for="name">Full name *</label>
            <input id="name" name="name" required maxlength="160" value="${esc(person?.name || "")}">
          </div>
          <div>
            <label for="phone">Phone number *</label>
            <input id="phone" name="phone" required maxlength="25" inputmode="tel" value="${esc(person?.phone || "")}">
          </div>
          <div class="full">
            <label for="address">Address</label>
            <textarea id="address" name="address" rows="2">${esc(person?.address || "")}</textarea>
          </div>

          <div class="section-divider"><div class="section-title">Room &amp; Stay Details</div></div>
          <div>
            <label for="room_number">Room number</label>
            <select id="room_number" name="room_number">
              <option value="">— Select room (optional) —</option>
              ${roomOptionsHtml}
            </select>
            <div id="room-warning" class="inline-warn" role="alert" style="display:none"></div>
          </div>
          <div>
            <label for="num_people">Number of people</label>
            <select id="num_people" name="num_people">${peopleOptionsHtml}</select>
            <div class="filehint">Shows matching Aadhaar and supporting document fields below.</div>
          </div>
          <div>
            <label for="check_in">Check-in</label>
            <div class="dt-wrap">
              <input id="check_in" type="text" name="check_in" value="${esc(formatInputFromIso(person?.checkIn))}" placeholder="dd-mm-yyyy hh:mm AM/PM" autocomplete="off">
              <button type="button" class="dt-btn" data-picker-for="check_in" aria-label="Open check-in calendar" title="Pick date &amp; time">${CAL_SVG}</button>
            </div>
            <div class="filehint">Type manually or click the calendar icon to select.</div>
          </div>
          <div>
            <label for="check_out">Check-out</label>
            <div class="dt-wrap">
              <input id="check_out" type="text" name="check_out" value="${esc(formatInputFromIso(person?.checkOut))}" placeholder="dd-mm-yyyy hh:mm AM/PM" autocomplete="off">
              <button type="button" class="dt-btn" data-picker-for="check_out" aria-label="Open check-out calendar" title="Pick date &amp; time">${CAL_SVG}</button>
            </div>
            <div class="filehint">Type manually or click the calendar icon. Leave blank if still checked in.</div>
          </div>

          <div class="section-divider"><div class="section-title">Payment</div></div>
          <div class="full">
            <label>Payment status</label>
            <div class="pay-options">
              <label class="pay-option" for="pay_cash">
                <input id="pay_cash" type="checkbox" name="payment_method" value="cash" ${paymentMethod !== "online" ? "checked" : ""}>
                <span>Cash</span>
              </label>
              <label class="pay-option" for="pay_online">
                <input id="pay_online" type="checkbox" name="payment_method" value="online" ${paymentMethod === "online" ? "checked" : ""}>
                <span>Online Payment</span>
              </label>
            </div>
            <div id="payment-screenshot-box" class="pay-upload" style="${paymentMethod !== "online" ? "display:none" : ""}">
              <label for="payment_screenshot" style="margin-top:0">Upload payment proof / screenshot</label>
              <input id="payment_screenshot" type="file" name="payment_screenshot" multiple accept=".pdf,.jpg,.jpeg,.png" ${paymentMethod !== "online" ? "disabled" : ""}>
              <div class="filehint">PDF, JPG, JPEG or PNG • Saved privately against this record (max 10 MB per file).</div>
            </div>
            ${
              existingShotsCount
                ? `<div id="existing-screenshot-note" class="filehint" style="margin-top:8px"></div>`
                : ""
            }
          </div>

          <div class="section-divider">
            <div class="section-title">Aadhaar &amp; Supporting Documents</div>
            <div class="filehint" style="margin-top:2px">PDF, JPG or PNG • Maximum 10 MB per file. Uploads are private and require sign-in to access.</div>
          </div>
          <div class="full">${memberSlotsHtml}</div>

          <div class="full">
            <label for="notes">Notes</label>
            <textarea id="notes" name="notes" rows="3">${esc(person?.notes || "")}</textarea>
          </div>
        </div>
        <div class="actions" style="margin-top:20px">
          <button class="btn" type="submit">Save record</button>
          <a class="btn secondary" href="${isEdit ? `/people/${personId}` : "/"}" data-link>Cancel</a>
        </div>
      </form>
    </div>
  `;

  // Payment mutually exclusive toggle
  const cashBox = document.getElementById("pay_cash");
  const onlineBox = document.getElementById("pay_online");
  const uploadBox = document.getElementById("payment-screenshot-box");
  const uploadInput = document.getElementById("payment_screenshot");
  const existingNote = document.getElementById("existing-screenshot-note");

  function syncPaymentUI() {
    const isOnline = onlineBox.checked;
    uploadBox.style.display = isOnline ? "block" : "none";
    uploadInput.disabled = !isOnline;
    if (!isOnline) uploadInput.value = "";
    if (existingNote) {
      const plural = existingShotsCount === 1 ? "" : "s";
      existingNote.textContent = isOnline
        ? `${existingShotsCount} payment proof file${plural} already saved on this record.`
        : `Previously uploaded payment proof (${existingShotsCount}) will be kept safely and will not be deleted.`;
    }
  }
  onlineBox.addEventListener("change", () => {
    if (onlineBox.checked) cashBox.checked = false;
    else if (!cashBox.checked) cashBox.checked = true;
    syncPaymentUI();
  });
  cashBox.addEventListener("change", () => {
    if (cashBox.checked) onlineBox.checked = false;
    else if (!onlineBox.checked) onlineBox.checked = true;
    syncPaymentUI();
  });
  syncPaymentUI();

  // Dynamic member slots
  const numPeopleSelect = document.getElementById("num_people");
  const memberSlots = document.querySelectorAll(".member-slot");
  function syncMemberSlots() {
    const count = parseInt(numPeopleSelect.value, 10) || 1;
    memberSlots.forEach((row) => {
      const slot = parseInt(row.dataset.slot, 10);
      const visible = slot <= count;
      row.style.display = visible ? "grid" : "none";
      row.querySelectorAll("input").forEach((inp) => { inp.disabled = !visible; });
      const heading = row.querySelector(".slot-heading");
      if (heading) heading.style.display = count > 1 ? "block" : "none";
    });
  }
  numPeopleSelect.addEventListener("change", syncMemberSlots);
  syncMemberSlots();

  // Room conflict live warning
  const roomSelect = document.getElementById("room_number");
  const checkInInput = document.getElementById("check_in");
  const checkOutInput = document.getElementById("check_out");
  const roomWarning = document.getElementById("room-warning");
  const bookings = bookingsData.bookings || [];

  function updateRoomAvailability() {
    const selected = roomSelect.value;
    const ci = toIsoMinute(parseDateTimeInput(checkInInput.value));
    const co = toIsoMinute(parseDateTimeInput(checkOutInput.value));
    const occupied = {};
    let conflict = null;
    for (const b of bookings) {
      if (overlaps(ci, co, b.check_in, b.check_out)) {
        occupied[b.room] = b;
        if (selected && b.room === selected && !conflict) conflict = b;
      }
    }
    roomSelect.querySelectorAll("option[value]").forEach((opt) => {
      if (!opt.value) return;
      opt.textContent = occupied[opt.value] ? `Room ${opt.value} (Occupied)` : `Room ${opt.value}`;
    });
    if (conflict) {
      roomWarning.textContent = `Room ${selected} is already assigned to ${conflict.name} (${conflict.window}). Choose another room or adjust the check-in/check-out dates.`;
      roomWarning.style.display = "block";
    } else if (ci && co && co <= ci) {
      roomWarning.textContent = "Check-out date and time must be after check-in.";
      roomWarning.style.display = "block";
    } else {
      roomWarning.style.display = "none";
      roomWarning.textContent = "";
    }
  }
  roomSelect.addEventListener("change", updateRoomAvailability);
  checkInInput.addEventListener("change", updateRoomAvailability);
  checkInInput.addEventListener("input", updateRoomAvailability);
  checkOutInput.addEventListener("change", updateRoomAvailability);
  checkOutInput.addEventListener("input", updateRoomAvailability);
  updateRoomAvailability();

  // Calendar picker buttons
  document.querySelectorAll("[data-picker-for]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const target = document.getElementById(btn.dataset.pickerFor);
      if (target) openCalendarPicker(target);
    });
  });

  // Form submit
  document.getElementById("person-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const submitBtn = form.querySelector("button[type=submit]");
    submitBtn.disabled = true;
    try {
      const fd = new FormData(form);
      const res = await apiFetch(isEdit ? `/api/people/${personId}` : "/api/people", {
        method: "POST",
        body: fd,
      });
      navigate(`/people/${res.id}`, { flash: { message: res.message, category: "success" } });
    } catch (err) {
      showFlash(err.message, "error");
      window.scrollTo({ top: 0, behavior: "smooth" });
      submitBtn.disabled = false;
    }
  });
}

async function renderDetail(personId) {
  const app = document.getElementById("app");
  app.innerHTML = `<p class="muted">Loading record…</p>`;
  let person;
  try {
    person = await apiFetch(`/api/people/${personId}`);
  } catch (err) {
    showFlash(err.message, "error");
    app.innerHTML = `<a class="btn secondary" href="/" data-link>Back to table</a>`;
    return;
  }
  document.title = `${person.name} · People Record Management`;

  const membersHtml = person.members.length
    ? `<div style="display:flex;flex-direction:column;gap:8px;margin-top:4px">
        ${person.members
          .map(
            (m) => `
          <div class="actions">
            ${person.numPeople > 1 || person.members.length > 1 ? `<span class="pill off">Person ${m.slot}</span>` : ""}
            <strong class="mono aadhaar-value" data-masked="XXXX-XXXX-${esc(m.last4)}" data-full="${esc(m.full)}">XXXX-XXXX-${esc(m.last4)}</strong>
            <button type="button" class="btn secondary small toggle-aadhaar" aria-pressed="false">Show</button>
          </div>`
          )
          .join("")}
      </div>`
    : `<strong>Not provided</strong>`;

  const shotsHtml = person.paymentScreenshots.length
    ? `<ul class="doc-list">${person.paymentScreenshots
        .map(
          (s) => `
        <li class="doc-item">
          <div>
            <strong>${esc(s.originalName)}</strong>
            <div class="muted" style="font-size:12px">Uploaded ${esc(formatTimestamp(s.uploadedAt))}</div>
          </div>
          <div class="actions">
            <a class="btn secondary small" href="/api/documents/${s.id}?inline=1" target="_blank" rel="noopener">Preview</a>
            <a class="btn secondary small" href="/api/documents/${s.id}">Download</a>
            <button type="button" class="btn danger small del-doc-btn" data-doc-id="${s.id}" data-label="payment proof file">Delete</button>
          </div>
        </li>`
        )
        .join("")}</ul>`
    : `<p class="muted" style="margin:0">${
        person.paymentMethod === "online"
          ? "No payment proof uploaded yet."
          : "Cash payment selected — no upload required."
      }</p>`;

  const docsHtml = person.documents.length
    ? `<ul class="doc-list">${person.documents
        .map(
          (d) => `
        <li class="doc-item">
          <div>
            <div class="actions" style="gap:6px">
              ${d.memberSlot && (person.numPeople > 1 || d.memberSlot > 1) ? `<span class="pill off">Person ${d.memberSlot}</span>` : ""}
              <strong>${esc(d.originalName)}</strong>
            </div>
            <div class="muted" style="font-size:12px">Uploaded ${esc(formatTimestamp(d.uploadedAt))}</div>
          </div>
          <div class="actions">
            <a class="btn secondary small" href="/api/documents/${d.id}?inline=1" target="_blank" rel="noopener">Preview</a>
            <a class="btn secondary small" href="/api/documents/${d.id}">Download</a>
            <button type="button" class="btn danger small del-doc-btn" data-doc-id="${d.id}" data-label="document">Delete</button>
          </div>
        </li>`
        )
        .join("")}</ul>`
    : `<p class="muted" style="margin:0">No documents uploaded. <a href="/people/${person.id}/edit" data-link>Edit this record</a> to upload files.</p>`;

  app.innerHTML = `
    <div class="actions" style="justify-content:space-between">
      <div>
        <h1>${esc(person.name)}</h1>
        <div class="muted">Record #${formatRecordId(person.id)}</div>
      </div>
      <div class="actions">
        <a class="btn" href="/people/${person.id}/edit" data-link>Edit record</a>
        <a class="btn secondary" href="/" data-link>Back to table</a>
      </div>
    </div>

    <div class="panel" style="margin-top:18px">
      <div class="grid">
        <div><div class="muted">Phone</div><strong>${esc(person.phone)}</strong></div>
        <div><div class="muted">Room number</div><strong>${person.roomNumber ? `Room ${esc(person.roomNumber)}` : "—"}</strong></div>
        <div><div class="muted">Number of people</div><strong>${person.numPeople} ${person.numPeople === 1 ? "person" : "people"}</strong></div>
        <div><div class="muted">Payment status</div>${
          person.paymentMethod === "online"
            ? `<span class="pill ok">Online Payment</span>`
            : `<span class="pill">Cash</span>`
        }</div>
        <div><div class="muted">Check-in</div><strong>${esc(formatIsoDisplay(person.checkIn))}</strong></div>
        <div><div class="muted">Check-out</div><strong>${esc(formatIsoDisplay(person.checkOut))}</strong></div>
        <div><div class="muted">Created</div><strong>${esc(formatTimestamp(person.createdAt))}</strong></div>
        <div class="full">
          <div class="muted">Aadhaar${person.members.length > 1 ? ` numbers (${person.members.length})` : ""}</div>
          ${membersHtml}
        </div>
        <div class="full"><div class="muted">Address</div><strong>${esc(person.address || "—")}</strong></div>
        <div class="full"><div class="muted">Notes</div><div style="white-space:pre-line">${esc(person.notes || "—")}</div></div>
      </div>
    </div>

    <div class="panel" style="margin-top:18px">
      <h2>Payment Proof / Screenshot${person.paymentScreenshots.length === 1 ? "" : "s"} (${person.paymentScreenshots.length})</h2>
      ${
        person.paymentMethod !== "online" && person.paymentScreenshots.length
          ? `<div class="inline-warn" style="margin-top:0;margin-bottom:10px">Payment status is currently <strong>Cash</strong>. The previously uploaded online payment proof ${person.paymentScreenshots.length === 1 ? "file is" : "files are"} safely retained below.</div>`
          : ""
      }
      ${shotsHtml}
    </div>

    <div class="panel" style="margin-top:18px">
      <h2>Documents (${person.documents.length})</h2>
      ${docsHtml}
    </div>

    <div class="panel" style="margin-top:18px">
      <h2>Delete record</h2>
      <p class="muted">This permanently deletes this record and all of its uploaded files.</p>
      <button type="button" class="btn danger" id="del-person-btn">Delete record</button>
    </div>
  `;

  document.querySelectorAll(".toggle-aadhaar").forEach((btn) => {
    btn.addEventListener("click", () => {
      const val = btn.parentElement.querySelector(".aadhaar-value");
      const shown = btn.getAttribute("aria-pressed") === "true";
      val.textContent = shown ? val.dataset.masked : val.dataset.full;
      btn.textContent = shown ? "Show" : "Hide";
      btn.setAttribute("aria-pressed", String(!shown));
    });
  });

  document.querySelectorAll(".del-doc-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!confirm(`Delete this ${btn.dataset.label} permanently?`)) return;
      btn.disabled = true;
      try {
        const res = await apiFetch(`/api/documents/${btn.dataset.docId}`, { method: "DELETE" });
        showFlash(res.message, "success");
        renderDetail(personId);
      } catch (err) {
        showFlash(err.message, "error");
        btn.disabled = false;
      }
    });
  });

  document.getElementById("del-person-btn").addEventListener("click", async (e) => {
    if (!confirm("Permanently delete this record and its documents?")) return;
    e.currentTarget.disabled = true;
    try {
      const res = await apiFetch(`/api/people/${personId}`, { method: "DELETE" });
      navigate("/", { flash: { message: res.message, category: "success" } });
    } catch (err) {
      showFlash(err.message, "error");
      e.currentTarget.disabled = false;
    }
  });
}

async function renderUsers() {
  document.title = "Users · People Record Management";
  const app = document.getElementById("app");
  app.innerHTML = `<p class="muted">Loading users…</p>`;
  let data;
  try {
    data = await apiFetch("/api/users");
  } catch (err) {
    showFlash(err.message, "error");
    app.innerHTML = "";
    return;
  }

  const rowsHtml = data.users
    .map((u) => {
      const isSelf = u.id === state.user.id;
      return `
        <tr>
          <td><strong>${esc(u.username)}</strong>${isSelf ? ` <span class="muted">(you)</span>` : ""}</td>
          <td>${u.isAdmin ? `<span class="pill">Admin</span>` : `<span class="pill off">Staff</span>`}</td>
          <td>${u.active ? `<span class="pill ok">Active</span>` : `<span class="pill off">Inactive</span>`}</td>
          <td>
            <div class="actions">
              ${
                !isSelf
                  ? `<button type="button" class="btn secondary small toggle-user-btn" data-user-id="${u.id}">${u.active ? "Deactivate" : "Activate"}</button>`
                  : ""
              }
              <button type="button" class="btn danger small del-user-btn" data-user-id="${u.id}" data-username="${esc(u.username)}" data-self="${isSelf ? "1" : "0"}">${isSelf ? "Delete my account" : "Delete"}</button>
            </div>
          </td>
        </tr>
      `;
    })
    .join("");

  app.innerHTML = `
    <h1>User accounts</h1>
    <p class="muted">Create individual logins for staff and manage account access.</p>
    <div class="grid" style="margin-top:18px;align-items:start">
      <div class="panel">
        <h2>Add new user</h2>
        <form id="add-user-form">
          <label for="username">Username *</label>
          <input id="username" name="username" required maxlength="80" autocomplete="off">
          <label for="password">Password (minimum ${MIN_PASSWORD_LENGTH} characters) *</label>
          <input id="password" type="password" name="password" required minlength="${MIN_PASSWORD_LENGTH}" autocomplete="new-password">
          <label class="inline-check">
            <input type="checkbox" name="is_admin" value="1">
            Make this user an administrator
          </label>
          <div style="margin-top:16px">
            <button class="btn" type="submit">Create user</button>
          </div>
        </form>
      </div>
      <div class="panel" style="padding:0;overflow:hidden">
        <div style="padding:18px 18px 10px"><h2 style="margin:0">Existing accounts (${data.users.length})</h2></div>
        <table>
          <thead><tr><th>Username</th><th>Role</th><th>Status</th><th>Action</th></tr></thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
    </div>
  `;

  document.getElementById("add-user-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const btn = form.querySelector("button[type=submit]");
    btn.disabled = true;
    try {
      const res = await apiFetch("/api/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: form.username.value.trim(),
          password: form.password.value,
          isAdmin: form.is_admin.checked,
        }),
      });
      showFlash(res.message, "success");
      renderUsers();
    } catch (err) {
      showFlash(err.message, "error");
      btn.disabled = false;
    }
  });

  document.querySelectorAll(".toggle-user-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      try {
        const res = await apiFetch(`/api/users/${btn.dataset.userId}/toggle`, { method: "POST" });
        showFlash(res.message, "success");
        renderUsers();
      } catch (err) {
        showFlash(err.message, "error");
        btn.disabled = false;
      }
    });
  });

  document.querySelectorAll(".del-user-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const isSelf = btn.dataset.self === "1";
      const msg = isSelf
        ? `Delete YOUR OWN account (${btn.dataset.username})? You will be signed out immediately.`
        : `Permanently delete user account ${btn.dataset.username}?`;
      if (!confirm(msg)) return;
      btn.disabled = true;
      try {
        const res = await apiFetch(`/api/users/${btn.dataset.userId}`, { method: "DELETE" });
        if (res.loggedOut) {
          state.user = null;
          state.needsSetup = Boolean(res.needsSetup);
          renderHeader();
          navigate(res.needsSetup ? "/setup" : "/login", { flash: { message: res.message, category: "success" } });
        } else {
          showFlash(res.message, "success");
          renderUsers();
        }
      } catch (err) {
        showFlash(err.message, "error");
        btn.disabled = false;
      }
    });
  });
}

route();
