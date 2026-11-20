const DEFAULTS = {
  token: "",
  owner: "",
  repo: "",
  branch: "main",
  pathTemplate: "{num}-{slug}.{ext}",
  syncOnlyAccepted: true,
  dailyGoal: 3,
  stats: { total: 0, easy: 0, medium: 0, hard: 0, days: [], streak: 0 },
  lastSync: null,
  syncHistory: [],
  activityDays: {},
  syncedIds: [],
  pollSeeded: false,
  seedIds: []
};

const OLD_PATH = "solutions/{slug}/{slug}.{ext}";
const MAX_SYNCED_IDS = 10000;
const MAX_STATS_DAYS = 3650;
const MAX_ACTIVITY_DAYS = 90;
const MAX_BULK_PAGES = 200;
const VALID_SUBMISSION_ID = /^\d{1,20}$/;
const VALID_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const VALID_REPO = /^[A-Za-z0-9._-]{1,100}$/;
const INVALID_BRANCH = /[\x00-\x1f\x7f~^:?*\[\\]|\.\.|^\/|\/$|\/\/|@\{|\.lock$/;
const RESERVED_PATHS = /^(?:\.git(?:\/|$)|\.github\/workflows(?:\/|$))/i;

let syncLock = Promise.resolve();
let bulkSyncLock = null;
let pollInFlight = false;

function freshDefaults() {
  return {
    ...DEFAULTS,
    stats: { ...DEFAULTS.stats, days: [] },
    syncHistory: [],
    activityDays: {},
    syncedIds: [],
    seedIds: []
  };
}

function isExtensionPageSender(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  if (sender.tab) return false;
  const baseUrl = chrome.runtime.getURL("");
  return typeof sender.url === "string" && sender.url.startsWith(baseUrl);
}

function isLeetCodeTabSender(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  if (!sender.tab) return false;
  const senderUrl = sender.url || sender.tab.url || "";
  return /^https:\/\/leetcode\.com(?:\/|$)/i.test(senderUrl);
}

function publicSettings(settings) {
  const token = String(settings.token || "").trim();
  const safe = { ...settings };
  delete safe.token;
  safe.hasToken = Boolean(token);
  safe.tokenHint = token.length >= 4 ? `••••${token.slice(-4)}` : "";
  return safe;
}

function sanitizeErrorMessage(message) {
  return String(message || "Something went wrong")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{10,}\b/g, "[redacted]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{10,}\b/g, "[redacted]");
}

chrome.runtime.onInstalled.addListener(async () => {
  const current = await chrome.storage.local.get(null);
  if (!current.pathTemplate || current.pathTemplate === OLD_PATH) {
    current.pathTemplate = DEFAULTS.pathTemplate;
  }
  await chrome.storage.local.set({ ...freshDefaults(), ...current });
  await ensurePollingAlarm();
});

chrome.runtime.onStartup.addListener(async () => {
  await ensurePollingAlarm();
  pollAcceptedSubmissions();
});

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === "leetsync-poll") pollAcceptedSubmissions();
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      if (!message || typeof message !== "object") {
        sendResponse({ ok: false, error: "Invalid message" });
        return;
      }

      // Content script action: only accepts a validated numeric submission ID and
      // re-fetches authoritative code/metadata directly inside the service worker.
      if (message.type === "syncSolution") {
        if (!isExtensionPageSender(sender) && !isLeetCodeTabSender(sender)) {
          sendResponse({ ok: false, error: "Unauthorized sender." });
          return;
        }
        const rawId = String(message.solution?.id || "").trim();
        if (!VALID_SUBMISSION_ID.test(rawId)) {
          sendResponse({ ok: false, error: "Invalid submission ID." });
          return;
        }
        const verified = await submissionToSolution({ id: rawId });
        sendResponse(await queuedSync(verified));
        return;
      }

      // All other actions are strictly restricted to extension pages (popup).
      if (!isExtensionPageSender(sender)) {
        sendResponse({ ok: false, error: "Unauthorized sender." });
        return;
      }

      if (message.type === "getSettings") {
        sendResponse(publicSettings(await loadSettings()));
        return;
      }
      if (message.type === "saveSettings") {
        const previous = await loadSettings();
        const incoming = message.settings && typeof message.settings === "object" ? message.settings : {};
        const settings = normalizeSettings({
          ...incoming,
          token: String(incoming.token || "").trim() || previous.token
        });
        const connection = await testConnection(settings);
        if (!connection.ok) {
          sendResponse(connection);
          return;
        }
        const resolvedSettings = {
          ...settings,
          branch: connection.branch || settings.branch || "main"
        };
        const destinationChanged = hasDestinationChanged(previous, resolvedSettings);
        const payload = destinationChanged
          ? {
              ...resolvedSettings,
              stats: { ...DEFAULTS.stats, days: [] },
              lastSync: null,
              syncedIds: [],
              syncHistory: [],
              activityDays: {},
              pollSeeded: false,
              seedIds: []
            }
          : resolvedSettings;
        await chrome.storage.local.set(payload);
        await ensurePollingAlarm();
        sendResponse({ ok: true, message: connection.message, settings: publicSettings(await loadSettings()) });
        pollAcceptedSubmissions();
        return;
      }
      if (message.type === "testConnection") {
        const previous = await loadSettings();
        const incoming = message.settings && typeof message.settings === "object" ? message.settings : previous;
        const candidate = normalizeSettings({
          ...incoming,
          token: String(incoming.token || "").trim() || previous.token
        });
        sendResponse(await testConnection(candidate));
        return;
      }
      if (message.type === "syncLatest") {
        sendResponse(await syncLatestAccepted());
        return;
      }
      if (message.type === "syncAllAccepted") {
        sendResponse(await syncAllAccepted());
        return;
      }
      if (message.type === "setDailyGoal") {
        const dailyGoal = Math.min(20, Math.max(1, Number.parseInt(message.dailyGoal, 10) || DEFAULTS.dailyGoal));
        await chrome.storage.local.set({ dailyGoal });
        sendResponse({ ok: true, dailyGoal });
        return;
      }
      if (message.type === "resetSettings") {
        await chrome.storage.local.clear();
        await chrome.storage.local.set(freshDefaults());
        sendResponse({ ok: true, settings: publicSettings(await loadSettings()) });
        return;
      }
      sendResponse({ ok: false, error: "Unknown message" });
    } catch (error) {
      const safeMsg = sanitizeErrorMessage(error?.message);
      console.error("LeetSync:", safeMsg);
      sendResponse({ ok: false, error: safeMsg });
    }
  })();
  return true;
});

async function ensurePollingAlarm() {
  const existing = await chrome.alarms.get("leetsync-poll");
  if (!existing) {
    await chrome.alarms.create("leetsync-poll", { periodInMinutes: 1 });
  }
}

function queuedSync(solution) {
  const run = syncLock.then(() => syncSolution(solution), () => syncSolution(solution));
  syncLock = run.catch(() => {});
  return run;
}

async function loadSettings() {
  const stored = await chrome.storage.local.get(null);
  if (!stored.pathTemplate || stored.pathTemplate === OLD_PATH) {
    stored.pathTemplate = DEFAULTS.pathTemplate;
    await chrome.storage.local.set({ pathTemplate: stored.pathTemplate });
  }
  const mergedStats = { ...DEFAULTS.stats, ...(stored.stats || {}) };
  mergedStats.days = Array.isArray(mergedStats.days) ? mergedStats.days : [];
  mergedStats.streak = calculateStreak(mergedStats.days);
  return { ...freshDefaults(), ...stored, stats: mergedStats };
}

function normalizeSettings(input = {}) {
  const merged = { ...DEFAULTS, ...input };
  const target = repositoryParts(merged);
  if (target) {
    merged.owner = target.owner;
    merged.repo = target.repo;
  }
  merged.token = String(merged.token || "").trim();
  merged.branch = input.branch === undefined ? String(merged.branch || "").trim() : String(input.branch || "").trim();
  let pathTemplate = String(merged.pathTemplate || DEFAULTS.pathTemplate).trim() || DEFAULTS.pathTemplate;
  if (pathTemplate === OLD_PATH) pathTemplate = DEFAULTS.pathTemplate;
  merged.syncOnlyAccepted = merged.syncOnlyAccepted !== false;
  return {
    token: merged.token,
    owner: merged.owner,
    repo: merged.repo,
    branch: merged.branch,
    pathTemplate,
    syncOnlyAccepted: merged.syncOnlyAccepted,
    dailyGoal: Math.min(20, Math.max(1, Number.parseInt(merged.dailyGoal, 10) || DEFAULTS.dailyGoal))
  };
}

function hasDestinationChanged(previous, next) {
  const oldTarget = repositoryParts(previous);
  const newTarget = repositoryParts(next);
  return !oldTarget || !newTarget
    || oldTarget.owner.toLowerCase() !== newTarget.owner.toLowerCase()
    || oldTarget.repo.toLowerCase() !== newTarget.repo.toLowerCase()
    || (previous.branch || "main") !== (next.branch || "main")
    || previous.pathTemplate !== next.pathTemplate;
}

async function githubFetch(url, options = {}, token) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Invalid GitHub API URL.");
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== "api.github.com") {
    throw new Error("Blocked request to untrusted host.");
  }
  const response = await fetch(parsed.href, {
    ...options,
    redirect: "error",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(options.headers || {})
    }
  });
  const text = await response.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { message: text }; }
  if (!response.ok) {
    const err = new Error(sanitizeErrorMessage(data.message || `GitHub returned ${response.status}`));
    err.status = response.status;
    throw err;
  }
  return data;
}

async function testConnection(settings) {
  if (!String(settings.token || "").trim()) return { ok: false, error: "Add a GitHub token first." };
  const target = repositoryParts(settings);
  if (!target) return { ok: false, error: "Enter a repository as owner/name, for example octocat/solutions." };
  const rawBranch = String(settings.branch || "").trim();
  if (rawBranch && INVALID_BRANCH.test(rawBranch)) {
    return { ok: false, error: "Enter a valid Git branch name." };
  }
  try {
    const repo = await githubFetch(
      `https://api.github.com/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}`,
      {},
      settings.token.trim()
    );
    if (repo.permissions && repo.permissions.push === false) {
      return { ok: false, error: `Connected to ${repo.full_name}, but this token lacks write (Contents: Read and write) access.` };
    }
    const branch = rawBranch || repo.default_branch || "main";
    if (INVALID_BRANCH.test(branch)) {
      return { ok: false, error: "Repository default branch name is invalid." };
    }
    try {
      await githubFetch(
        `https://api.github.com/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/branches/${encodeURIComponent(branch)}`,
        {},
        settings.token.trim()
      );
    } catch (error) {
      if (error.status === 404) {
        if (repo.size === 0 && (!rawBranch || branch === (repo.default_branch || "main"))) {
          return { ok: true, branch, message: `Connected to ${repo.full_name} (${branch} — empty repo, will initialize on first sync).` };
        }
        return { ok: false, error: `Connected to ${repo.full_name}, but branch "${branch}" was not found.` };
      }
      throw error;
    }
    return { ok: true, branch, message: `Connected to ${repo.full_name} (${branch}).` };
  } catch (error) {
    if (error.status === 404 || /not found/i.test(error.message)) {
      return { ok: false, error: "Repository not found, or this token does not have access to it." };
    }
    if (error.status === 401 || /bad credentials|unauthorized/i.test(error.message)) {
      return { ok: false, error: "GitHub rejected this token. Check that it is copied correctly and has not expired." };
    }
    return { ok: false, error: sanitizeErrorMessage(error.message) };
  }
}

async function pollAcceptedSubmissions() {
  if (pollInFlight || bulkSyncLock) return;
  pollInFlight = true;
  try {
    const settings = await loadSettings();
    if (!settings.token || !repositoryParts(settings)) return;
    const list = await listRecentSubmissions();
    const ids = list.map(item => String(item.id || "")).filter(id => VALID_SUBMISSION_ID.test(id));
    if (!settings.pollSeeded) {
      await chrome.storage.local.set({ pollSeeded: true, seedIds: ids });
      return;
    }
    const known = new Set([...(settings.syncedIds || []), ...(settings.seedIds || [])].map(String));
    for (const item of [...list].reverse()) {
      const id = String(item.id || "");
      if (!VALID_SUBMISSION_ID.test(id) || known.has(id) || (settings.syncOnlyAccepted && !isAccepted(item))) continue;
      try {
        const solution = await submissionToSolution(item);
        const result = await queuedSync(solution);
        if (result?.ok) known.add(id);
      } catch (error) {
        console.warn("LeetSync poll item:", sanitizeErrorMessage(error.message));
      }
    }
  } catch (error) {
    console.warn("LeetSync poll:", sanitizeErrorMessage(error.message));
  } finally {
    pollInFlight = false;
  }
}

async function syncLatestAccepted() {
  const settings = await loadSettings();
  if (!settings.token || !repositoryParts(settings)) {
    throw new Error("Open LeetSync and connect a GitHub repository first.");
  }
  const list = await listRecentSubmissions();
  const accepted = list.find(isAccepted);
  if (!accepted) throw new Error("No accepted submission found. Log in to LeetCode in Chrome and solve a problem first.");
  return queuedSync(await submissionToSolution(accepted));
}

async function syncAllAccepted() {
  if (bulkSyncLock) return bulkSyncLock;
  bulkSyncLock = (async () => {
    const settings = await loadSettings();
    if (!settings.token || !repositoryParts(settings)) {
      throw new Error("Open LeetSync and connect a GitHub repository first.");
    }
    const known = new Set((settings.syncedIds || []).map(String));
    let offset = 0;
    let pages = 0;
    let scanned = 0;
    let synced = 0;
    let skipped = 0;
    let failed = 0;
    let usedFallback = false;
    const pageSize = 20;
    const toSync = [];
    const seenInScan = new Set();

    while (pages < MAX_BULK_PAGES) {
      const page = await listSubmissionsPage(offset, pageSize);
      const list = page.list;
      usedFallback ||= page.fallback;
      if (!list.length) break;
      scanned += list.length;
      pages += 1;
      for (const item of list) {
        const id = String(item.id || "");
        if (!VALID_SUBMISSION_ID.test(id) || seenInScan.has(id) || !isAccepted(item)) continue;
        seenInScan.add(id);
        if (known.has(id)) {
          skipped += 1;
          continue;
        }
        toSync.push(item);
      }
      if (!page.hasNext || page.fallback) break;
      offset += list.length;
    }

    for (const item of toSync.reverse()) {
      const id = String(item.id || "");
      try {
        const result = await queuedSync(await submissionToSolution(item));
        if (!result?.ok) {
          failed += 1;
        } else if (result.skipped) {
          known.add(id);
          skipped += 1;
        } else {
          known.add(id);
          synced += 1;
        }
      } catch (error) {
        failed += 1;
        console.warn("LeetSync bulk sync:", sanitizeErrorMessage(error.message));
      }
    }

    if (!scanned) throw new Error("No submissions found. Log in to LeetCode in Chrome and try again.");
    if (!synced && failed) throw new Error("Could not sync the accepted submissions. Check your GitHub connection and try again.");
    const scope = usedFallback ? " from the most recent submissions" : "";
    const failures = failed ? ` ${failed} could not be synced.` : "";
    return {
      ok: true,
      message: synced
        ? `Synced ${synced} accepted solution${synced === 1 ? "" : "s"}${scope}.${failures}`
        : `All accepted submissions already synced${scope}.`,
      synced,
      skipped,
      failed
    };
  })();
  try {
    return await bulkSyncLock;
  } finally {
    bulkSyncLock = null;
  }
}

async function submissionToSolution(item) {
  const id = String(item.id);
  const detail = await getSubmissionDetails(id);
  const slug = detail.slug || item.titleSlug || item.title_slug || "";
  const needsQuestion = slug && (!detail.title || !detail.difficulty || !detail.num);
  const question = needsQuestion ? await getQuestion(slug) : {};
  return {
    id,
    code: detail.code,
    language: detail.language || item.langName || item.lang || "",
    status: detail.status || statusOf(item),
    slug,
    title: question.title || detail.title || item.title,
    difficulty: question.difficulty || detail.difficulty,
    num: question.num || detail.num || problemNumber(item.title),
    solvedAt: item.timestamp || detail.timestamp
  };
}

async function listRecentSubmissions() {
  const page = await listSubmissionsPage(0, 20);
  return page.list;
}

async function listSubmissionsPage(offset, limit) {
  try {
    const data = await leetcodeGraphql(`
      query recentSubmissions($offset: Int!, $limit: Int!) {
        submissionList(offset: $offset, limit: $limit) {
          hasNext
          submissions { id title titleSlug statusDisplay lang timestamp }
        }
      }
    `, { offset, limit });
    const list = data?.submissionList?.submissions;
    if (Array.isArray(list)) {
      const hasNext = typeof data?.submissionList?.hasNext === "boolean"
        ? data.submissionList.hasNext
        : list.length >= limit;
      return { list, hasNext, fallback: false };
    }
  } catch (error) {
    if (error.code === "NO_SESSION") throw error;
  }
  if (offset > 0) return { list: [], hasNext: false, fallback: true };
  const data = await leetcodeGraphql(`
    query globalData {
      userStatus { username isSignedIn }
    }
  `);
  const username = data?.userStatus?.username;
  if (!username) throw new Error("Could not read LeetCode submissions. Stay logged in to leetcode.com in Chrome.");
  const ac = await leetcodeGraphql(`
    query recentAc($username: String!, $limit: Int!) {
      recentAcSubmissionList(username: $username, limit: $limit) {
        id title titleSlug timestamp
      }
    }
  `, { username, limit });
  const list = ac?.recentAcSubmissionList;
  if (!Array.isArray(list)) throw new Error("Could not read LeetCode submissions. Stay logged in to leetcode.com in Chrome.");
  return { list: list.map(item => ({ ...item, statusDisplay: "Accepted" })), hasNext: false, fallback: true };
}

async function getSubmissionDetails(id) {
  if (!VALID_SUBMISSION_ID.test(String(id))) {
    throw new Error("Invalid submission ID.");
  }
  const numericId = Number(id);
  const data = await leetcodeGraphql(`
    query submissionDetails($submissionId: Int!) {
      submissionDetails(submissionId: $submissionId) {
        code
        timestamp
        statusDisplay
        lang { name }
        question { title titleSlug difficulty questionFrontendId }
      }
    }
  `, { submissionId: numericId });
  const detail = data?.submissionDetails;
  if (!detail?.code) throw new Error("LeetCode did not return the submitted code.");
  return {
    code: detail.code,
    timestamp: detail.timestamp,
    status: detail.statusDisplay,
    language: detail.lang?.name,
    title: detail.question?.title,
    slug: detail.question?.titleSlug,
    difficulty: String(detail.question?.difficulty || "").toLowerCase(),
    num: detail.question?.questionFrontendId
  };
}

async function getQuestion(slug) {
  try {
    const data = await leetcodeGraphql(`
      query questionTitle($titleSlug: String!) {
        question(titleSlug: $titleSlug) {
          questionFrontendId
          title
          titleSlug
          difficulty
        }
      }
    `, { titleSlug: slug });
    const question = data?.question;
    if (!question) return {};
    return {
      num: question.questionFrontendId,
      title: question.title,
      slug: question.titleSlug,
      difficulty: String(question.difficulty || "").toLowerCase()
    };
  } catch {
    return {};
  }
}

async function leetcodeGraphql(query, variables) {
  const [session, csrf] = await Promise.all([
    chrome.cookies.get({ url: "https://leetcode.com", name: "LEETCODE_SESSION" }),
    chrome.cookies.get({ url: "https://leetcode.com", name: "csrftoken" })
  ]);
  if (!session?.value) {
    const err = new Error("Log in to leetcode.com in Chrome. LeetSync uses that session to read accepted code.");
    err.code = "NO_SESSION";
    throw err;
  }
  const response = await fetch("https://leetcode.com/graphql/", {
    method: "POST",
    credentials: "include",
    redirect: "error",
    headers: {
      "content-type": "application/json",
      ...(csrf?.value ? { "x-csrftoken": csrf.value } : {})
    },
    body: JSON.stringify({ query, variables })
  });
  const text = await response.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = null; }
  if (!response.ok || !data || data.errors) {
    throw new Error(data?.errors?.[0]?.message || `LeetCode GraphQL request failed (${response.status}).`);
  }
  return data.data;
}

async function syncSolution(solution) {
  if (!solution || typeof solution !== "object") {
    return { ok: false, error: "Invalid submission payload." };
  }
  const settings = await loadSettings();
  const target = repositoryParts(settings);
  if (!String(settings.token || "").trim() || !target) {
    return { ok: false, error: "Open LeetSync and connect a GitHub repository first." };
  }
  if (!solution.num || !solution.difficulty || solution.difficulty === "unknown") {
    const extra = solution.slug ? await getQuestion(solution.slug) : {};
    solution = {
      ...extra,
      ...solution,
      num: solution.num || extra.num,
      difficulty: (solution.difficulty && solution.difficulty !== "unknown") ? solution.difficulty : extra.difficulty
    };
  }
  const status = String(solution.status || "");
  if (settings.syncOnlyAccepted && !/^accepted$/i.test(status)) {
    return { ok: true, skipped: true, message: `${status || "Not accepted"} — not synced.` };
  }
  if (!solution.code) return { ok: false, error: "LeetCode did not return the submitted code." };

  const id = solution.id ? String(solution.id) : "";
  const syncedIds = (settings.syncedIds || []).map(String);
  if (id && syncedIds.includes(id)) {
    return { ok: true, skipped: true, message: "Already synced this submission." };
  }

  const token = settings.token.trim();
  const branch = settings.branch || "main";
  const path = makePath(settings.pathTemplate, solution);
  if (RESERVED_PATHS.test(path)) {
    return { ok: false, error: `Refused to write to protected path "${path}". Update your Solution path template.` };
  }
  const base = `https://api.github.com/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/contents/${path.split("/").map(encodeURIComponent).join("/")}`;
  let existing;
  try {
    existing = await githubFetch(`${base}?ref=${encodeURIComponent(branch)}`, {}, token);
  } catch (error) {
    if (error.status !== 404 && !/not found|empty/i.test(error.message)) throw error;
  }

  if (Array.isArray(existing)) {
    return { ok: false, error: `Cannot save solution: "${path}" is a directory in your repository.` };
  }

  const content = bytesToBase64(new TextEncoder().encode(withTrailingNewline(solution.code)));
  if (existing?.content && existing.content.replace(/\s/g, "") === content) {
    await rememberSync(id, { ok: true, skipped: true, message: `Already up to date: ${path}`, path }, solution);
    return { ok: true, skipped: true, message: `Already up to date: ${path}`, path };
  }

  const cleanTitle = String(solution.title || solution.slug || "solution").replace(/[\r\n\x00-\x1f\x7f]/g, " ").trim().slice(0, 120);
  const body = {
    message: `${existing ? "Update" : "Add"} ${solution.num ? `${solution.num}. ` : ""}${cleanTitle}`,
    content,
    branch
  };
  if (existing?.sha) body.sha = existing.sha;
  await githubFetch(base, {
    method: "PUT",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" }
  }, token);

  await updateStats(solution, Boolean(existing));
  const result = { ok: true, message: `${existing ? "Updated" : "Synced"} ${path}`, path };
  await rememberSync(id, result, solution);
  return result;
}

async function rememberSync(id, result, solution) {
  const stored = await chrome.storage.local.get({
    syncedIds: [],
    syncHistory: [],
    activityDays: {},
    lastSync: null
  });
  const syncedIds = [...new Set([...(stored.syncedIds || []).map(String), id].filter(Boolean))].slice(-MAX_SYNCED_IDS);

  if (result.skipped) {
    await chrome.storage.local.set({ syncedIds });
    return;
  }

  const item = {
    id,
    title: solution.title || solution.slug || "Untitled problem",
    slug: solution.slug || "",
    difficulty: String(solution.difficulty || "unknown").toLowerCase(),
    path: result.path || "",
    at: Date.now()
  };
  const prevHistory = stored.syncHistory || [];
  const syncHistory = [
    item,
    ...(id ? prevHistory.filter(entry => String(entry.id || "") !== id) : prevHistory)
  ].slice(0, 30);

  const date = localDateKey(solutionDate(solution.solvedAt));
  const activityDays = { ...(stored.activityDays || {}) };
  activityDays[date] = Math.min(99, Number(activityDays[date] || 0) + 1);
  const cutoffMs = Date.now() - MAX_ACTIVITY_DAYS * 86400000;
  for (const key of Object.keys(activityDays)) {
    const parsed = parseDateKeyUtc(key);
    if (!Number.isFinite(parsed) || parsed < cutoffMs) delete activityDays[key];
  }

  await chrome.storage.local.set({
    syncedIds,
    syncHistory,
    activityDays,
    lastSync: { ...result, title: solution.title || solution.slug, slug: solution.slug, at: Date.now() }
  });
}

function repositoryParts(settings) {
  let owner = String(settings.owner || settings.repository || "").trim();
  let repo = String(settings.repo || "").trim();
  const source = [owner, repo, settings.repository].find(value => /github\.com\//i.test(String(value || "")));
  if (source) {
    try {
      const url = new URL(source.startsWith("http") ? source : `https://${source}`);
      const parts = url.pathname.split("/").filter(Boolean);
      if (/^(?:www\.)?github\.com$/i.test(url.hostname) && parts.length >= 2) {
        owner = parts[0];
        repo = parts[1];
      } else {
        return null;
      }
    } catch {
      return null;
    }
  } else if (!repo && owner.includes("/")) {
    const parts = owner.split("/").filter(Boolean);
    if (parts.length >= 2) [owner, repo] = parts;
  } else if (repo.includes("/")) {
    const parts = repo.split("/").filter(Boolean);
    if (parts.length >= 2) [owner, repo] = parts.slice(-2);
  }
  owner = owner.replace(/^@/, "").replace(/^\/+|\/+$/g, "");
  repo = repo.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  if (!VALID_OWNER.test(owner) || !VALID_REPO.test(repo) || repo === "." || repo === "..") {
    return null;
  }
  return { owner, repo };
}

function makePath(template, solution) {
  const ext = extensionFor(solution.language);
  const num = String(solution.num || problemNumber(solution.title) || "").replace(/\D/g, "");
  const values = {
    num,
    slug: sanitizePathPart(solution.slug || "problem"),
    title: sanitizePathPart(solution.title || solution.slug || "problem"),
    difficulty: sanitizePathPart(solution.difficulty || "unknown"),
    lang: sanitizePathPart(solution.language || "text"),
    ext: sanitizePathPart(ext)
  };
  let path = String(template || DEFAULTS.pathTemplate).replace(/[\x00-\x1f\x7f]/g, "");
  if (!values.num) path = path.replace(/\{num\}[-_.\s]?/g, "");
  path = path.replace(/\{(num|slug|title|difficulty|lang|ext)\}/g, (_, key) => values[key]);
  path = path
    .replace(/\\/g, "/")
    .split("/")
    .map(part => part.trim())
    .filter(part => part && part !== "." && part !== "..")
    .join("/");
  return path || `${values.num ? `${values.num}-` : ""}${values.slug}.${ext}`;
}

function problemNumber(title = "") {
  return String(title).match(/^(\d+)/)?.[1] || "";
}

function sanitizePathPart(value) {
  return String(value)
    .replace(/[\x00-\x1f\x7f<>:"|?*\\/]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^\.+/, "")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "file";
}

function extensionFor(language = "") {
  const key = String(language).toLowerCase().replace(/\s+/g, "");
  return ({
    python: "py", python3: "py", pythonml: "py", pythondata: "py", pandas: "py",
    javascript: "js", typescript: "ts", java: "java", cpp: "cpp", "c++": "cpp", c: "c",
    csharp: "cs", "c#": "cs", golang: "go", go: "go", rust: "rs", kotlin: "kt",
    swift: "swift", ruby: "rb", php: "php", scala: "scala", dart: "dart", sql: "sql",
    mysql: "sql", mssql: "sql", oraclesql: "sql", oracle: "sql", postgresql: "sql",
    bash: "sh", shell: "sh", racket: "rkt", erlang: "erl", elixir: "ex", html: "html",
    cangjie: "cj"
  })[key] || "txt";
}

function isAccepted(item) {
  return /^accepted$/i.test(statusOf(item));
}

function statusOf(item = {}) {
  const raw = item.statusDisplay || item.status_display || item.status_msg || item.status;
  if (raw === 10 || raw === "10" || item.status_code === 10 || item.statusCode === 10) return "Accepted";
  return String(raw || "");
}

async function updateStats(solution, alreadyExists) {
  const stored = await chrome.storage.local.get({ stats: DEFAULTS.stats });
  const stats = { ...DEFAULTS.stats, ...(stored.stats || {}) };
  if (!alreadyExists) {
    stats.total += 1;
    const difficulty = String(solution.difficulty || "").toLowerCase();
    if (["easy", "medium", "hard"].includes(difficulty)) stats[difficulty] += 1;
  }
  const dayKey = localDateKey(solutionDate(solution.solvedAt));
  stats.days = [...new Set([...(stats.days || []), dayKey])].sort().slice(-MAX_STATS_DAYS);
  stats.streak = calculateStreak(stats.days);
  await chrome.storage.local.set({ stats });
}

function calculateStreak(days) {
  const active = new Set(days);
  const cursor = new Date();
  cursor.setHours(0, 0, 0, 0);
  if (!active.has(localDateKey(cursor))) cursor.setDate(cursor.getDate() - 1);
  let streak = 0;
  while (active.has(localDateKey(cursor))) {
    streak += 1;
    cursor.setDate(cursor.getDate() - 1);
  }
  return streak;
}

function parseDateKeyUtc(key) {
  const match = String(key || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return NaN;
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

function localDateKey(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function solutionDate(value) {
  const timestamp = Number(value);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return new Date();
  return new Date(timestamp < 1e12 ? timestamp * 1000 : timestamp);
}

function withTrailingNewline(code) {
  return /(?:\n|\r\n)$/.test(code) ? code : `${code}\n`;
}

function bytesToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(binary);
}
