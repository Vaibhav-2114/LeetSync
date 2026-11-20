const $ = (id) => document.getElementById(id);
function fitPopupHeight() {
  const dpr = window.devicePixelRatio || 1;
  // On Windows fractional DPI (125%, 150%, 175%), Chrome clamps popup height to 600 physical px.
  // Keeping height <= floor(584 / dpr) prevents Chrome from ever showing an outer scrollbar.
  const isFractionalDpi = dpr > 1 && dpr < 2;
  const target = isFractionalDpi
    ? Math.min(470, Math.max(360, Math.floor(584 / dpr)))
    : 510;
  document.documentElement.style.setProperty("--popup-height", `${target}px`);
}
fitPopupHeight();
let settings = {};
let noticeTimer;
const SVG_NS = "http://www.w3.org/2000/svg";
const templateTokens = [
  "{num}",
  "{slug}",
  "{title}",
  "{difficulty}",
  "{lang}",
  "{ext}",
];
const syncButtons = () => [$("syncLatest"), $("syncAll"), $("syncAllProgress")];

document
  .querySelectorAll(".nav button")
  .forEach((button) =>
    button.addEventListener("click", () => showView(button.dataset.view)),
  );
$("settingsForm").addEventListener("submit", saveSettings);
$("backSettings").addEventListener("click", () => showView("trackView"));
$("toggleToken").addEventListener("click", (event) => {
  const input = $("token");
  const show = input.type === "password";
  input.type = show ? "text" : "password";
  event.currentTarget.textContent = show ? "Hide" : "Show";
  event.currentTarget.setAttribute("aria-pressed", show ? "true" : "false");
  event.currentTarget.setAttribute("aria-label", show ? "Hide token" : "Show token");
});
$("test").addEventListener("click", testConnection);
$("syncLatest").addEventListener("click", (event) =>
  runSync(event.currentTarget, "syncLatest", "Sync last accepted"),
);
$("syncAll").addEventListener("click", (event) =>
  runSync(event.currentTarget, "syncAllAccepted", "Sync all unsynced"),
);
$("syncAllProgress").addEventListener("click", (event) =>
  runSync(event.currentTarget, "syncAllAccepted", "Sync all"),
);
$("increaseGoal").addEventListener("click", () => changeGoal(1));
$("decreaseGoal").addEventListener("click", () => changeGoal(-1));
$("openRepo").addEventListener("click", () => {
  if (settings.owner && settings.repo)
    chrome.tabs.create({
      url: `https://github.com/${encodeURIComponent(settings.owner)}/${encodeURIComponent(settings.repo)}`,
    });
});
$("pathTemplate").addEventListener("input", renderPathPreview);
$("templateChips").replaceChildren(
  ...templateTokens.map((token) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "chip";
    button.textContent = token;
    button.addEventListener("click", () => insertToken(token));
    return button;
  }),
);
$("resetSettings").addEventListener("click", () =>
  $("confirmReset").showModal(),
);
$("cancelReset").addEventListener("click", () => $("confirmReset").close());
$("confirmResetButton").addEventListener("click", resetSettings);

if (chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.stats || changes.lastSync || changes.syncHistory || changes.activityDays || changes.dailyGoal) {
      chrome.runtime.sendMessage({ type: "getSettings" })
        .then((fresh) => {
          if (fresh && typeof fresh === "object") {
            settings = fresh;
            renderStats();
          }
        })
        .catch(() => {});
    }
  });
}

load();

async function load() {
  try {
    settings = await chrome.runtime.sendMessage({ type: "getSettings" });
    render();
  } catch (error) {
    notify(error.message || "Could not load settings.", true);
  }
}

function isConnected() {
  return Boolean(settings.hasToken && settings.owner && settings.repo);
}

function createCheckSvg() {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 20 20");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", "m4.5 10.5 3.5 3.5 7.5-8");
  svg.append(path);
  return svg;
}

function showView(id) {
  document
    .querySelectorAll(".view")
    .forEach((view) => view.classList.toggle("hidden", view.id !== id));
  document.querySelectorAll(".nav button").forEach((button) => {
    const active = button.dataset.view === id;
    button.classList.toggle("active", active);
    if (active) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });
  const currentView = $(id);
  if (currentView) {
    currentView.scrollTop = 0;
    requestAnimationFrame(() => {
      currentView.scrollTop = 0;
    });
  }
  if (id === "settingsView") fillSettings();
}

function render() {
  const connected = isConnected();
  const statusEl = $("connectionStatus");
  statusEl.replaceChildren(document.createElement("i"), document.createTextNode(connected ? "Synced" : "Setup"));
  statusEl.classList.toggle("offline", !connected);
  showView(connected ? "trackView" : "settingsView");
  renderStats();
}

function renderStats() {
  const connected = isConnected();
  const stats = {
    total: 0,
    easy: 0,
    medium: 0,
    hard: 0,
    days: [],
    streak: 0,
    ...(settings.stats || {}),
  };
  for (const key of ["total", "easy", "medium", "hard"])
    $(key).textContent = stats[key] || 0;

  const easyCount = Number(stats.easy) || 0;
  const mediumCount = Number(stats.medium) || 0;
  const hardCount = Number(stats.hard) || 0;
  const diffSum = easyCount + mediumCount + hardCount;
  if (diffSum > 0) {
    const easyPct = (easyCount / diffSum) * 100;
    const mediumPct = (mediumCount / diffSum) * 100;
    const hardPct = (hardCount / diffSum) * 100;
    $("donut").style.setProperty("--portion", `${easyPct}%`);
    $("donut").style.setProperty("--portion2", `${easyPct + mediumPct}%`);
    $("donut").style.setProperty("--portion3", "100%");
    $("distEasy").style.width = `${easyPct}%`;
    $("distMedium").style.width = `${mediumPct}%`;
    $("distHard").style.width = `${hardPct}%`;
  } else {
    $("donut").style.setProperty("--portion", "0%");
    $("donut").style.setProperty("--portion2", "0%");
    $("donut").style.setProperty("--portion3", "0%");
    $("distEasy").style.width = "0%";
    $("distMedium").style.width = "0%";
    $("distHard").style.width = "0%";
  }
  $("insightEasy").textContent = easyCount;
  $("insightMedium").textContent = mediumCount;
  $("insightHard").textContent = hardCount;

  const last = settings.lastSync;
  $("lastWhen").textContent = last?.at
    ? `Last synced · ${relative(last.at)}`
    : "No solutions synced yet";
  $("lastTitle").textContent =
    last?.title || last?.slug || last?.path || "Submit an accepted solution on LeetCode";
  $("repository").textContent = connected
    ? `${settings.owner}/${settings.repo}`
    : "Connect a GitHub repository";
  $("branchLabel").textContent = connected ? (settings.branch || "main") : "";
  $("openRepo").disabled = !connected;

  const activity = {};
  for (const day of stats.days || []) activity[day] = 1;
  for (const [day, val] of Object.entries(settings.activityDays || {})) {
    const num = Number(val) || 0;
    if (num > 0) activity[day] = Math.max(activity[day] || 0, num);
  }
  const today = dateKey(new Date());
  const count = Number(activity[today] || 0);
  const goal = Number(settings.dailyGoal) || 3;
  $("solvedToday").textContent = count;
  $("dailyGoalLabel").textContent = goal;
  $("goalBar").style.width = `${Math.min(100, (count / goal) * 100)}%`;
  $("goalHint").textContent =
    count >= goal
      ? "Daily goal reached."
      : count
        ? `${goal - count} more today to reach your goal.`
        : "Sync an accepted solve to get started.";

  const currentStreak = Number(stats.streak) || 0;
  const bestStreak = maxStreak(stats.days || []);
  $("streak").textContent = currentStreak;
  $("streakUnit").textContent = currentStreak === 1 ? "day" : "days";
  $("maxStreak").textContent = bestStreak;
  $("maxStreakUnit").textContent = bestStreak === 1 ? "day" : "days";
  $("dailyGoal").textContent = goal;

  const timeline = $("timeline");
  timeline.replaceChildren();
  let recent = 0;
  for (let offset = 27; offset >= 0; offset--) {
    const date = new Date();
    date.setHours(0, 0, 0, 0);
    date.setDate(date.getDate() - offset);
    const value = Number(activity[dateKey(date)] || 0);
    recent += value;
    const cell = document.createElement("i");
    cell.className =
      value >= 3 ? "many" : value === 2 ? "two" : value ? "one" : "";
    cell.title = `${date.toLocaleDateString()}: ${value} solved`;
    timeline.append(cell);
  }
  $("activityCount").textContent = `${recent} ${recent === 1 ? "solve" : "solves"}`;
  renderHistory(settings.syncHistory || []);
  renderInsights(stats, count);
}

function renderHistory(entries) {
  const list = $("history");
  list.replaceChildren();
  if (!entries.length) {
    const li = document.createElement("li");
    li.textContent = "No solutions synced yet.";
    list.append(li);
    return;
  }
  for (const entry of entries.slice(0, 15)) {
    const li = document.createElement("li"),
      dot = document.createElement("i"),
      box = document.createElement("div"),
      title = document.createElement("b"),
      meta = document.createElement("small"),
      time = document.createElement("time");
    dot.className = "check";
    dot.setAttribute("aria-hidden", "true");
    dot.append(createCheckSvg());
    title.textContent = entry.title || entry.slug || "Solution";
    meta.textContent =
      [entry.difficulty, entry.path].filter(Boolean).join(" · ") || "LeetCode";
    time.textContent = relative(entry.at);
    box.append(title, meta);
    li.append(dot, box, time);
    list.append(li);
  }
}

function renderInsights(stats, todayCount) {
  const ranked = ["easy", "medium", "hard"].map((key) => [
    key,
    Number(stats[key]) || 0,
  ]);
  ranked.sort((a, b) => b[1] - a[1]);
  const hasSolved = ranked[0][1] > 0;
  $("insightMessage").textContent = todayCount
    ? `You synced ${todayCount} accepted solution${todayCount === 1 ? "" : "s"} today.`
    : hasSolved
      ? `${stats.total || 0} accepted solutions backed up to GitHub.`
      : "Your synced solutions will appear here.";
  $("strongest").textContent = hasSolved
    ? `${capitalize(ranked[0][0])} · ${ranked[0][1]}`
    : "No data yet";
  $("focus").textContent = hasSolved
    ? `${capitalize(ranked[2][0])} · ${ranked[2][1]}`
    : "Start with Easy";
  $("recommendation").textContent = stats.streak
    ? `Keep your ${stats.streak}-day streak going.`
    : "Sync your first accepted solution.";
  $("recommendationDetail").textContent =
    "Insights are computed locally from your LeetSync history.";
}

function fillSettings() {
  const connected = isConnected();
  const tokenInput = $("token");
  tokenInput.value = "";
  tokenInput.type = "password";
  tokenInput.required = !settings.hasToken;
  tokenInput.placeholder = settings.hasToken
    ? `Saved (${settings.tokenHint || "••••"}) — leave blank to keep`
    : "github_pat_…";
  $("toggleToken").textContent = "Show";
  $("toggleToken").setAttribute("aria-pressed", "false");
  $("toggleToken").setAttribute("aria-label", "Show token");
  $("repositoryInput").value =
    settings.owner && settings.repo ? `${settings.owner}/${settings.repo}` : "";
  $("branch").value = settings.branch || "main";
  $("pathTemplate").value = settings.pathTemplate || "{num}-{slug}.{ext}";
  $("syncOnlyAccepted").checked = settings.syncOnlyAccepted !== false;
  $("settingsTitle").textContent = connected
    ? "Repository settings"
    : "Connect GitHub";
  $("settingsDescription").textContent = connected
    ? "Update where your accepted solutions are saved."
    : "Connect the repository where LeetSync saves your solutions.";
  $("saveButton").textContent = connected
    ? "Save changes"
    : "Save and connect";
  $("backSettings").classList.toggle("hidden", !connected);
  renderPathPreview();
}

function formSettings() {
  return {
    token: $("token").value.trim(),
    repository: $("repositoryInput").value.trim(),
    owner: $("repositoryInput").value.trim(),
    repo: "",
    branch: $("branch").value.trim(),
    pathTemplate: $("pathTemplate").value.trim(),
    syncOnlyAccepted: $("syncOnlyAccepted").checked,
    dailyGoal: settings.dailyGoal || 3,
  };
}

async function saveSettings(event) {
  event.preventDefault();
  const button = $("saveButton");
  const prevLabel = button.textContent;
  button.disabled = true;
  button.textContent = "Saving…";
  try {
    const result = await chrome.runtime.sendMessage({
      type: "saveSettings",
      settings: formSettings(),
    });
    if (!result?.ok)
      throw new Error(result?.error || "Could not connect to GitHub.");
    settings =
      result.settings ||
      (await chrome.runtime.sendMessage({ type: "getSettings" }));
    $("token").value = "";
    notify(result.message || "Settings saved.");
    render();
  } catch (error) {
    notify(error.message, true);
  } finally {
    button.disabled = false;
    button.textContent = isConnected() ? "Save changes" : prevLabel;
  }
}

async function testConnection(event) {
  const button = event.currentTarget;
  button.disabled = true;
  button.textContent = "Testing…";
  try {
    const result = await chrome.runtime.sendMessage({
      type: "testConnection",
      settings: formSettings(),
    });
    notify(
      result?.ok ? result.message : result?.error || "Connection failed.",
      !result?.ok,
    );
  } catch (error) {
    notify(error.message, true);
  } finally {
    button.disabled = false;
    button.textContent = "Test connection";
  }
}

async function runSync(button, type, label) {
  const allButtons = syncButtons();
  allButtons.forEach((btn) => { btn.disabled = true; });
  button.textContent = "Syncing…";
  try {
    const result = await chrome.runtime.sendMessage({ type });
    notify(
      result?.ok ? result.message : result?.error || "Sync failed.",
      !result?.ok,
    );
    settings = await chrome.runtime.sendMessage({ type: "getSettings" });
    renderStats();
  } catch (error) {
    notify(error.message || "Sync failed.", true);
  } finally {
    allButtons.forEach((btn) => { btn.disabled = false; });
    button.textContent = label;
  }
}

async function changeGoal(delta) {
  const result = await chrome.runtime.sendMessage({
    type: "setDailyGoal",
    dailyGoal: Math.min(
      20,
      Math.max(1, (Number(settings.dailyGoal) || 3) + delta),
    ),
  });
  if (result?.ok) {
    settings.dailyGoal = result.dailyGoal;
    renderStats();
  }
}

async function resetSettings(event) {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const result = await chrome.runtime.sendMessage({ type: "resetSettings" });
    if (!result?.ok)
      throw new Error(result?.error || "Could not clear settings.");
    settings = result.settings;
    $("confirmReset").close();
    notify("Connection and local sync history cleared.");
    render();
  } catch (error) {
    notify(error.message, true);
  } finally {
    button.disabled = false;
  }
}

function insertToken(token) {
  const input = $("pathTemplate");
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? input.value.length;
  input.setRangeText(token, start, end, "end");
  input.focus();
  renderPathPreview();
}

function renderPathPreview() {
  const template = $("pathTemplate").value.trim() || "{num}-{slug}.{ext}";
  const example = {
    num: "1",
    slug: "two-sum",
    title: "Two-Sum",
    difficulty: "easy",
    lang: "python",
    ext: "py",
  };
  const rendered = template
    .replace(/\{(num|slug|title|difficulty|lang|ext)\}/g, (_, key) => example[key])
    .replace(/\\/g, "/")
    .split("/")
    .map((part) => part.trim())
    .filter((part) => part && part !== "." && part !== "..")
    .join("/");
  $("pathPreview").textContent = `Preview: ${rendered || "1-two-sum.py"}`;
}

function dateKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function relative(value) {
  const ts = new Date(value).getTime();
  if (!Number.isFinite(ts)) return "";
  const mins = Math.max(0, Math.round((Date.now() - ts) / 60000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  if (mins < 1440) {
    const hrs = Math.round(mins / 60);
    return `${hrs} hr ago`;
  }
  const days = Math.round(mins / 1440);
  return `${days} ${days === 1 ? "day" : "days"} ago`;
}

function maxStreak(days) {
  let best = 0,
    run = 0,
    prev = null;
  for (const key of [...new Set(days)].sort()) {
    const match = String(key).match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) continue;
    const utcDay = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    run = prev !== null && utcDay - prev === 86400000 ? run + 1 : 1;
    best = Math.max(best, run);
    prev = utcDay;
  }
  return best;
}

function capitalize(word) {
  return word ? word[0].toUpperCase() + word.slice(1) : "";
}

function notify(message, error = false) {
  clearTimeout(noticeTimer);
  $("notice").textContent = message || "";
  $("notice").classList.toggle("error", error);
  if (message) noticeTimer = setTimeout(() => notify(""), error ? 7000 : 4500);
}
