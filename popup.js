const dashboard = document.getElementById("dashboard");
const setup = document.getElementById("setup");
const notice = document.getElementById("notice");
let currentSettings = {};
let editing = false;

load();

document.getElementById("settingsButton").addEventListener("click", openSetup);
document.getElementById("changeRepo").addEventListener("click", openSetup);
document.getElementById("backButton").addEventListener("click", () => {
  editing = false;
  render(currentSettings);
});
document.getElementById("toggleToken").addEventListener("click", event => {
  const input = document.getElementById("token");
  const hidden = input.type === "password";
  input.type = hidden ? "text" : "password";
  event.currentTarget.textContent = hidden ? "Hide" : "Show";
});
document.getElementById("settingsForm").addEventListener("submit", async event => {
  event.preventDefault();
  const button = document.getElementById("saveButton");
  button.disabled = true;
  try {
    const result = await chrome.runtime.sendMessage({ type: "saveSettings", settings: readForm() });
    if (!result?.ok) throw new Error(result?.error || "Could not connect to GitHub.");
    currentSettings = result.settings || await chrome.runtime.sendMessage({ type: "getSettings" });
    editing = false;
    show(result.message || "Connected. Accepted solutions will sync automatically.");
    render(currentSettings);
  } catch (error) {
    show(error.message, true);
  } finally {
    button.disabled = false;
  }
});
document.getElementById("test").addEventListener("click", async event => {
  const button = event.currentTarget;
  button.disabled = true;
  button.textContent = "Checking…";
  try {
    const result = await chrome.runtime.sendMessage({ type: "testConnection", settings: readForm() });
    show(result.ok ? result.message : result.error, !result.ok);
  } catch (error) {
    show(error.message, true);
  } finally {
    button.disabled = false;
    button.textContent = "Test connection";
  }
});
document.getElementById("syncLatest").addEventListener("click", async event => {
  const button = event.currentTarget;
  button.disabled = true;
  button.textContent = "Syncing…";
  try {
    const result = await chrome.runtime.sendMessage({ type: "syncLatest" });
    show(result?.ok ? (result.message || "Synced the last accepted solution.") : (result?.error || "Could not sync."), !result?.ok);
    currentSettings = await chrome.runtime.sendMessage({ type: "getSettings" });
    render(currentSettings);
  } catch {
    show("Reload the LeetCode tab and try again.", true);
  } finally {
    button.disabled = false;
    button.textContent = "Sync last accepted";
  }
});

function openSetup() {
  editing = true;
  render(currentSettings);
}

async function load() {
  try {
    currentSettings = await chrome.runtime.sendMessage({ type: "getSettings" });
    render(currentSettings);
  } catch (error) {
    show(error.message, true);
  }
}

function render(settings) {
  const connected = Boolean(settings.token && settings.owner && settings.repo);
  dashboard.classList.toggle("hidden", !connected || editing);
  setup.classList.toggle("hidden", connected && !editing);
  document.getElementById("settingsButton").classList.toggle("hidden", !connected || editing);
  document.getElementById("backButton").classList.toggle("hidden", !connected);

  if (connected && !editing) renderDashboard(settings);
  else {
    document.getElementById("setupTitle").textContent = connected ? "Repository settings" : "Connect GitHub";
    document.getElementById("setupDescription").textContent = connected
      ? "Change the destination repo, branch, or what gets synced."
      : "Accepted solutions sync in the background while you stay logged in to LeetCode in Chrome. The token never leaves this browser.";
    document.getElementById("saveButton").textContent = connected ? "Save changes" : "Save and connect";
    fillForm(settings);
  }
}

function renderDashboard(settings) {
  const stats = settings.stats || { total: 0, easy: 0, medium: 0, hard: 0, days: [] };
  document.getElementById("streak").textContent = stats.streak || 0;
  document.getElementById("total").textContent = stats.total || 0;
  for (const key of ["easy", "medium", "hard"]) document.getElementById(key).textContent = stats[key] || 0;

  const easy = Number(stats.easy) || 0;
  const medium = Number(stats.medium) || 0;
  const hard = Number(stats.hard) || 0;
  const counted = easy + medium + hard || Number(stats.total) || 0;
  const meter = document.getElementById("meter");
  meter.replaceChildren();
  if (counted) {
    for (const [value, color] of [[easy, "var(--easy)"], [medium, "var(--medium)"], [hard, "var(--hard)"]]) {
      if (!value) continue;
      const slice = document.createElement("span");
      slice.style.flex = String(value);
      slice.style.background = color;
      meter.append(slice);
    }
  }

  const days = new Set(stats.days || []);
  const week = document.getElementById("week");
  week.replaceChildren();
  for (let offset = 6; offset >= 0; offset--) {
    const date = new Date();
    date.setHours(0, 0, 0, 0);
    date.setDate(date.getDate() - offset);
    const key = localDateKey(date);
    const day = document.createElement("li");
    day.className = `week-day${days.has(key) ? " active" : ""}${offset === 0 ? " today" : ""}`;
    day.innerHTML = `<span>${date.toLocaleDateString(undefined, { weekday: "narrow" })}</span><b></b>`;
    day.title = date.toLocaleDateString();
    week.append(day);
  }

  document.getElementById("repository").textContent = `${settings.owner}/${settings.repo}`;
  document.getElementById("branchLabel").textContent = settings.branch || "main";
  document.getElementById("syncState").textContent = "Automatic sync";
  document.getElementById("openRepo").href = `https://github.com/${encodeURIComponent(settings.owner)}/${encodeURIComponent(settings.repo)}`;
  const last = settings.lastSync;
  document.getElementById("lastSync").textContent = last?.at
    ? `Last synced ${last.title || "solution"} · ${formatDate(last.at)}`
    : "Solve a problem on LeetCode. New accepts sync automatically.";
}

function fillForm(settings) {
  document.getElementById("token").value = settings.token || "";
  document.getElementById("repositoryInput").value = settings.owner && settings.repo ? `${settings.owner}/${settings.repo}` : "";
  document.getElementById("branch").value = settings.branch || "main";
  document.getElementById("pathTemplate").value = settings.pathTemplate || "{num}-{slug}.{ext}";
  document.getElementById("syncOnlyAccepted").checked = settings.syncOnlyAccepted !== false;
}

function readForm() {
  return {
    token: document.getElementById("token").value.trim(),
    repository: document.getElementById("repositoryInput").value.trim(),
    owner: document.getElementById("repositoryInput").value.trim(),
    repo: "",
    branch: document.getElementById("branch").value.trim(),
    pathTemplate: document.getElementById("pathTemplate").value.trim(),
    syncOnlyAccepted: document.getElementById("syncOnlyAccepted").checked
  };
}

function localDateKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function formatDate(timestamp) {
  return new Date(timestamp).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function show(message, error = false) {
  notice.textContent = message || "";
  notice.className = `notice${error ? " error" : ""}`;
}
