(() => {
  if (window.top !== window) return;

  const GRAPHQL = "/graphql/";
  const widget = document.createElement("aside");
  widget.id = "leetsync-widget";
  widget.hidden = true;
  widget.innerHTML = '<span class="leetsync-dot"></span><span class="leetsync-text">LeetSync</span>';
  const text = widget.querySelector(".leetsync-text");
  const style = document.createElement("style");
  style.textContent = `
    #leetsync-widget { position: fixed; z-index: 2147483647; right: 16px; bottom: 16px; display: flex; align-items: center; gap: 8px; max-width: min(320px, calc(100vw - 32px)); padding: 10px 12px; border: 1px solid #2a3344; border-radius: 8px; color: #e8edf5; background: #151922; font: 12px/1.35 ui-sans-serif, system-ui, sans-serif; cursor: pointer; }
    #leetsync-widget[hidden] { display: none !important; }
    .leetsync-dot { width: 7px; height: 7px; border-radius: 50%; flex: 0 0 auto; background: #2ee59d; }
    #leetsync-widget.loading .leetsync-dot { background: #f5c14a; animation: leetsync-pulse 1s infinite; }
    #leetsync-widget.error .leetsync-dot { background: #ff5d73; }
    @keyframes leetsync-pulse { 50% { opacity: .35; } }
    @media (prefers-reduced-motion: reduce) { #leetsync-widget.loading .leetsync-dot { animation: none; } }
  `;

  let hideTimer;
  let pollTimer;
  let lastHandledId = "";
  let knownSubmissionId = "";
  const pendingIds = new Set();
  const inFlight = new Set();

  ready(() => {
    document.documentElement.append(style, widget);
    widget.addEventListener("click", () => { widget.hidden = true; });
    window.addEventListener("message", event => {
      if (event.source !== window || event.data?.source !== "leetsync") return;
      inspectPayload(event.data.url, event.data.body);
    });
    watchNavigation();
    document.addEventListener("click", onClick, true);
    document.addEventListener("keydown", onKey, true);
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message.type !== "syncLatest") return;
      syncLatestAccepted().then(sendResponse).catch(error => sendResponse({ ok: false, error: error.message }));
      return true;
    });
    getSubmissions().then(list => { knownSubmissionId = getId(list[0]); }).catch(() => {});
  });

  function ready(fn) {
    if (document.documentElement) fn();
    else document.addEventListener("DOMContentLoaded", fn, { once: true });
  }

  function currentSlug() {
    return location.pathname.match(/\/problems\/([^/]+)/)?.[1] || "";
  }

  function show(message, state = "", duration = 5000) {
    clearTimeout(hideTimer);
    widget.hidden = false;
    widget.className = state;
    text.textContent = message;
    if (duration) hideTimer = setTimeout(() => { widget.hidden = true; }, duration);
  }

  function onClick(event) {
    const button = event.target.closest?.("button, a, div[role='button']");
    if (button && isSubmitControl(button)) waitForNewSubmission();
  }

  function onKey(event) {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") waitForNewSubmission();
  }

  function isSubmitControl(node) {
    const marker = `${node.textContent || ""} ${node.getAttribute("aria-label") || ""} ${node.getAttribute("data-e2e-locator") || ""}`.toLowerCase();
    if (!marker.includes("submit")) return false;
    if (/(submissions|subscribe|submitted)/.test(marker)) return false;
    return /console-submit-button|submit/.test(marker);
  }

  function waitForNewSubmission() {
    const slug = currentSlug();
    if (!slug) return;
    clearTimeout(pollTimer);
    show("Waiting for LeetCode…", "loading", 0);
    pollTimer = setTimeout(() => pollForSubmission(knownSubmissionId), 900);
  }

  function inspectPayload(url, text) {
    const path = String(url || "");
    if (!text) return;
    let data;
    try { data = JSON.parse(text); } catch { return; }

    const submitId = data?.submission_id || data?.submissionId;
    if (submitId && /\/submit\/?(\?|$)/.test(path)) {
      pendingIds.add(String(submitId));
      show("LeetCode is judging…", "loading", 0);
      finishSubmission(String(submitId));
      return;
    }

    const checkId = data?.submission_id || path.match(/\/submissions\/detail\/(\d+)\/check/)?.[1];
    if (checkId && data?.state === "SUCCESS" && pendingIds.has(String(checkId))) {
      finishSubmission(String(checkId), data);
    }
  }

  async function pollForSubmission(baselineId) {
    for (let attempt = 0; attempt < 20; attempt++) {
      await wait(attempt ? 1600 : 800);
      if (inFlight.size) return;
      try {
        const latest = (await getSubmissions())[0];
        const id = getId(latest);
        if (!id || id === baselineId) continue;
        pendingIds.add(id);
        const status = statusOf(latest);
        if (isPending(status)) {
          show("LeetCode is judging…", "loading", 0);
          continue;
        }
        await finishSubmission(id, latest);
        return;
      } catch (error) {
        if (attempt === 19) show(error.message || "Could not read this submission", "error", 9000);
      }
    }
    if (!inFlight.size) show("Timed out waiting for LeetCode. Use Sync last accepted in the extension.", "error", 10000);
  }

  async function finishSubmission(id, seed = {}) {
    if (!id || inFlight.has(id) || lastHandledId === id) return;
    inFlight.add(id);
    lastHandledId = id;
    knownSubmissionId = id;
    try {
      show("Fetching your solution…", "loading", 0);
      const judged = await waitForJudge(id, seed);
      const status = statusOf(judged);
      if (isPending(status)) throw new Error("LeetCode is still judging this submission.");
      const detail = await getSubmission(id);
      const result = await chrome.runtime.sendMessage({
        type: "syncSolution",
        solution: {
          id,
          code: detail.code || judged.code,
          language: languageOf(detail, judged),
          status,
          slug: currentSlug() || detail.slug,
          title: detail.title || getTitle(),
          difficulty: detail.difficulty || getDifficulty(),
          num: detail.num || getQuestionNumber()
        }
      });
      if (result?.ok) show(result.message || "Synced to GitHub", result.skipped ? "" : "", 7000);
      else show(result?.error || "Could not sync to GitHub", "error", 9000);
      return result || { ok: false, error: "Could not sync to GitHub" };
    } catch (error) {
      lastHandledId = "";
      show(error.message || "Could not sync this submission", "error", 9000);
      return { ok: false, error: error.message || "Could not sync this submission" };
    } finally {
      inFlight.delete(id);
      pendingIds.delete(id);
    }
  }

  async function syncLatestAccepted() {
    const slug = currentSlug();
    if (!slug) return { ok: false, error: "Open a LeetCode problem page first." };
    show("Finding last accepted solution…", "loading", 0);
    const submissions = await getSubmissions();
    const accepted = submissions.find(item => /^accepted$/i.test(statusOf(item)));
    if (!accepted) {
      show("No accepted submission found for this problem", "error", 8000);
      return { ok: false, error: "No accepted submission found for this problem." };
    }
    const id = getId(accepted);
    lastHandledId = "";
    inFlight.delete(id);
    return await finishSubmission(id, accepted) || { ok: false, error: "Could not sync." };
  }

  async function waitForJudge(id, seed) {
    if (seed && !isPending(statusOf(seed)) && (seed.code || statusOf(seed))) return seed;
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        const response = await fetch(`/submissions/detail/${encodeURIComponent(id)}/check/`, { credentials: "include" });
        if (response.ok) {
          const data = await response.json();
          if (data.state === "SUCCESS" || (data.status_msg && !isPending(data.status_msg))) return data;
        }
      } catch {}
      await wait(1200);
    }
    return seed || {};
  }

  async function getSubmissions() {
    const slug = currentSlug();
    if (!slug) return [];
    try {
      const data = await graphql(`
        query questionSubmissions($titleSlug: String!) {
          questionSubmissionList(offset: 0, limit: 20, questionSlug: $titleSlug) {
            submissions { id statusDisplay lang langName title titleSlug }
          }
        }
      `, { titleSlug: slug });
      const list = data?.questionSubmissionList?.submissions;
      if (Array.isArray(list)) return list;
    } catch {}
    try {
      const data = await graphql(`
        query submissionList($offset: Int!, $limit: Int!, $slug: String) {
          submissionList(offset: $offset, limit: $limit, questionSlug: $slug) {
            submissions { id statusDisplay lang title titleSlug }
          }
        }
      `, { offset: 0, limit: 20, slug });
      const list = data?.submissionList?.submissions;
      if (Array.isArray(list)) return list.filter(item => !slug || item.titleSlug === slug || !item.titleSlug);
    } catch {}
    const response = await fetch(`/api/submissions/${encodeURIComponent(slug)}/?offset=0&limit=20`, { credentials: "include" });
    if (!response.ok) throw new Error(`LeetCode submissions request failed (${response.status}).`);
    const data = await response.json();
    const list = Array.isArray(data) ? data : (data.submissions_dump || data.submissions || data.data?.submissions || []);
    return Array.isArray(list) ? list : [];
  }

  async function getSubmission(id) {
    const numericId = Number(id);
    try {
      const data = await graphql(`
        query submissionDetails($submissionId: Int!) {
          submissionDetails(submissionId: $submissionId) {
            code
            statusDisplay
            lang { name }
            question { title titleSlug difficulty questionFrontendId }
          }
        }
      `, { submissionId: Number.isFinite(numericId) ? numericId : id });
      const detail = data?.submissionDetails;
      if (detail) {
        return {
          code: detail.code,
          status: detail.statusDisplay,
          language: detail.lang?.name,
          title: detail.question?.title,
          slug: detail.question?.titleSlug,
          difficulty: String(detail.question?.difficulty || "").toLowerCase(),
          num: detail.question?.questionFrontendId
        };
      }
    } catch {}
    const response = await fetch(`/api/submission/${encodeURIComponent(id)}/`, { credentials: "include" });
    if (!response.ok) throw new Error("Could not fetch the submitted code from LeetCode.");
    const data = await response.json();
    const submission = data.submission || data;
    return {
      code: submission.code,
      status: submission.status_display || submission.statusDisplay,
      language: submission.lang || submission.language,
      title: submission.title,
      slug: submission.title_slug || submission.titleSlug
    };
  }

  async function graphql(query, variables) {
    const csrf = document.cookie.match(/(?:^|;\s*)csrftoken=([^;]*)/)?.[1];
    const response = await fetch(GRAPHQL, {
      method: "POST",
      credentials: "include",
      headers: {
        "content-type": "application/json",
        ...(csrf ? { "x-csrftoken": decodeURIComponent(csrf) } : {})
      },
      body: JSON.stringify({ query, variables })
    });
    const data = await response.json();
    if (!response.ok || data.errors) throw new Error(data.errors?.[0]?.message || "LeetCode GraphQL request failed.");
    return data.data;
  }

  function getId(submission) {
    return submission ? String(submission.id || submission.submission_id || "") : "";
  }

  function statusOf(submission = {}) {
    const raw = submission.statusDisplay || submission.status_display || submission.status_msg || submission.status;
    if (raw === 10 || raw === "10" || submission.status_code === 10 || submission.statusCode === 10) return "Accepted";
    return String(raw || "");
  }

  function languageOf(detail, judged) {
    const value = detail.language || judged.langName || judged.pretty_lang || judged.lang || judged.language || "";
    return typeof value === "object" && value ? (value.name || value.verboseName || "") : value;
  }

  function isPending(status) {
    return /pending|judging|queued|running|started/i.test(String(status));
  }

  function questionHeading() {
    const node = document.querySelector('[data-cy="question-title"], [data-e2e-locator="question-title"]');
    return node?.textContent?.trim() || document.title.replace(/\s*-\s*LeetCode.*$/i, "").trim();
  }

  function getQuestionNumber() {
    return questionHeading().match(/^(\d+)/)?.[1] || "";
  }

  function getTitle() {
    return questionHeading().replace(/^\d+\.\s*/, "") || currentSlug();
  }

  function getDifficulty() {
    const node = document.querySelector('[diff], [class*="text-difficulty"], [class*="text-sd-easy"], [class*="text-sd-medium"], [class*="text-sd-hard"]');
    const label = node?.textContent?.trim();
    if (/^(easy|medium|hard)$/i.test(label || "")) return label.toLowerCase();
    return "unknown";
  }

  function watchNavigation() {
    let last = location.href;
    const check = () => {
      if (location.href === last) return;
      last = location.href;
      knownSubmissionId = "";
      getSubmissions().then(list => { knownSubmissionId = getId(list[0]); }).catch(() => {});
    };
    window.addEventListener("popstate", check);
    const push = history.pushState;
    const replace = history.replaceState;
    history.pushState = function (...args) { const result = push.apply(this, args); check(); return result; };
    history.replaceState = function (...args) { const result = replace.apply(this, args); check(); return result; };
    setInterval(check, 1500);
  }

  function wait(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
})();
