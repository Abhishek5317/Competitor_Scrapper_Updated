let allRows = [];
let currentFilter = "all";

// TAB SWITCHING 
function switchTab(tab) {
  document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
  document.querySelectorAll(".tab-content").forEach((t) => t.classList.add("hidden"));
  document.getElementById(`tab-${tab}`).classList.remove("hidden");
  document.querySelectorAll(".tab")[["search","csv","manual"].indexOf(tab)].classList.add("active");
  hideError();
}

//SCRAPE (Python Playwright) 
async function scrape() {
  const query = document.getElementById("searchQuery").value.trim();
  if (!query) return alert("Please enter a competitor name and location.");

  const btn = document.getElementById("scrapeBtn");
  btn.disabled = true;
  btn.textContent = "Scraping…";
  document.getElementById("scrapeLoader").classList.remove("hidden");
  document.getElementById("results").classList.add("hidden");
  hideError();

  try {
    const res = await fetch("/api/scrape", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query }),
    });
    const data = await res.json();
    if (!res.ok) return showError(data.error);
    renderResults(data, `Results for: ${query}`);
  } catch (err) {
    showError("Network error: " + err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = "Scrape Menu";
    document.getElementById("scrapeLoader").classList.add("hidden");
  }
}

// CSV UPLOAD 
async function uploadCSV() {
  const file = document.getElementById("csvFile").files[0];
  if (!file) return;

  document.getElementById("csvFileName").textContent = `📄 ${file.name}`;
  document.getElementById("csvFileName").classList.remove("hidden");
  hideError();

  const formData = new FormData();
  formData.append("file", file);

  try {
    const res = await fetch("/api/upload-csv", {
      method: "POST",
      body: formData,
    });
    const data = await res.json();
    if (!res.ok) return showError(data.error);
    renderResults(data, `Results from: ${file.name}`);
  } catch (err) {
    showError("Upload error: " + err.message);
  }
}

// MANUAL ENTRY
function addRow() {
  const row = document.createElement("div");
  row.className = "item-row";
  row.innerHTML = `
    <input type="text" class="item-name" placeholder="e.g. Margherita Pizza" />
    <input type="number" class="item-price" placeholder="299" />
    <button class="remove-btn" onclick="removeRow(this)">✕</button>
  `;
  document.getElementById("itemRows").appendChild(row);
}

function removeRow(btn) {
  const rows = document.querySelectorAll(".item-row");
  if (rows.length > 1) btn.closest(".item-row").remove();
}

async function compareManual() {
  const rows = document.querySelectorAll(".item-row");
  const products = [];

  rows.forEach((row) => {
    const name = row.querySelector(".item-name").value.trim();
    const price = parseFloat(row.querySelector(".item-price").value);
    if (name && !isNaN(price)) products.push({ name, price });
  });

  if (products.length === 0) return alert("Please add at least one item.");
  hideError();

  try {
    const res = await fetch("/api/compare-manual", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ products }),
    });
    const data = await res.json();
    if (!res.ok) return showError(data.error);
    renderResults(data, "Manual Comparison Results");
  } catch (err) {
    showError("Error: " + err.message);
  }
}

// RENDER RESULTS 
function renderResults({ comparison, summary }, title = "Results") {
  allRows = comparison;
  document.getElementById("resultsTitle").textContent = title;

  document.getElementById("summaryCards").innerHTML = `
    <div class="card">
      <div class="number">${summary.totalScraped}</div>
      <div class="label">Items Found</div>
    </div>
    <div class="card">
      <div class="number">${summary.totalMatched}</div>
      <div class="label">Matched</div>
    </div>
    <div class="card green-card">
      <div class="number">${summary.weCheaper}</div>
      <div class="label">We're Cheaper</div>
    </div>
    <div class="card yellow-card">
      <div class="number">${summary.equal}</div>
      <div class="label">Same Price</div>
    </div>
    <div class="card red-card">
      <div class="number">${summary.wePricier}</div>
      <div class="label">We're Pricier</div>
    </div>
  `;

  renderTable(allRows);
  document.getElementById("results").classList.remove("hidden");

  document.querySelectorAll(".filter").forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll(".filter").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      currentFilter = btn.dataset.filter;
      const filtered = currentFilter === "all"
        ? allRows
        : allRows.filter((r) => r.status === currentFilter);
      renderTable(filtered);
    };
  });

  document.getElementById("results").scrollIntoView({ behavior: "smooth" });
}

function renderTable(rows) {
  const statusMap = {
    we_cheaper: { label: "We're Cheaper ↓", cls: "badge-green" },
    equal:      { label: "Same Price",       cls: "badge-yellow" },
    we_pricier: { label: "We're Pricier ↑",  cls: "badge-red" },
    no_match:   { label: "No Match",          cls: "badge-grey" },
  };

  document.getElementById("tableBody").innerHTML = rows.map((row) => {
    const s = statusMap[row.status];
    const diff = row.difference !== null
      ? row.difference > 0
        ? `<span class="diff-positive">+₹${row.difference}</span>`
        : row.difference < 0
          ? `<span class="diff-negative">-₹${Math.abs(row.difference)}</span>`
          : `<span class="diff-zero">₹0</span>`
      : `<span class="no-match-text">—</span>`;

    const deviation = (row.percentDifference !== null && row.percentDifference !== undefined)
      ? row.percentDifference > 0
        ? `<span class="diff-positive">+${row.percentDifference}%</span>`
        : row.percentDifference < 0
          ? `<span class="diff-negative">${row.percentDifference}%</span>`
          : `<span class="diff-zero">0%</span>`
      : `<span class="no-match-text">—</span>`;

    return `
      <tr>
        <td>${row.competitorProduct}</td>
        <td>₹${row.competitorPrice}</td>
        <td>${row.dominosProduct ?? '<span class="no-match-text">—</span>'}</td>
        <td>${row.dominosPrice !== null ? "₹" + row.dominosPrice : '<span class="no-match-text">—</span>'}</td>
        <td>${diff}</td>
        <td>${deviation}</td>
        <td><span class="status-badge ${s.cls}">${s.label}</span></td>
      </tr>`;
  }).join("");
}

//DOWNLOAD CSV 
function downloadCSV() {
  if (allRows.length === 0) return;

  const headers = ["Competitor Product","Their Price","Domino's Match","Our Price","Difference","Deviation %","Status"];
  const rows = allRows.map((r) => [
    `"${r.competitorProduct}"`,
    r.competitorPrice,
    `"${r.dominosProduct ?? ""}"`,
    r.dominosPrice ?? "",
    r.difference ?? "",
    r.percentDifference ?? "",
    r.status,
  ]);

  const csv = [headers, ...rows].map((r) => r.join(",")).join("\n");
  const blob = new Blob([csv], { type: "text/csv" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "price_comparison.csv";
  a.click();
  URL.revokeObjectURL(url);
}

//HELPERS 
function showError(msg) {
  const el = document.getElementById("error");
  el.textContent = msg;
  el.classList.remove("hidden");
}

function hideError() {
  document.getElementById("error").classList.add("hidden");
}