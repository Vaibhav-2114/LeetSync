(() => {
  if (window.top !== window) return;

  const GRAPHQL = "/graphql/";
  const VALID_SUBMISSION_ID = /^\d{1,20}$/;

  const widget = document.createElement("aside");
  widget.id = "leetsync-widget";
  widget.hidden = true;
  const dot = document.createElement("span");
  dot.className = "leetsync-dot";
  const text = document.createElement("span");
  text.className = "leetsync-text";
  text.textContent = "LeetSync";
  widget.append(dot, text);

  const style = document.createElement("style");
  style.textContent = `
    #leetsync-widget { position: fixed; z-index: 2147483647; right: 16px; bottom: 16px; display: flex; align-items: center; gap: 8px; max-width: min(320px, calc(100vw - 32px)); padding: 9px 12px; border: 1px solid #222731; border-radius: 8px; color: #f0f2f5; background: #13161c; font: 12px/1.35 -apple-system, BlinkMacSystemFont, "Inter", ui-sans-serif, system-ui, sans-serif; box-shadow: 0 8px 24px rgba(0,0,0,.45); cursor: pointer; }
    #leetsync-widget[hidden] { display: none !important; }
    .leetsync-dot { width: 7px; height: 7px; border-radius: 50%; flex: 0 0 auto; background: #34d399; }
    #leetsync-widget.loading .leetsync-dot { background: #f59e0b; animation: leetsync-pulse 1s infinite; }
    #leetsync-widget.error .leetsync-dot { background: #f43f5e; }
    #leetsync-widget.skipped .leetsync-dot { background: #8b949e; }
    @keyframes leetsync-pulse { 50% { opacity: .35; } }
    @media (prefers-reduced-motion: reduce) { #leetsync-widget.loading .leetsync-dot { animation: none; } }
  `;

  let hideTimer;
  let pollTimer;
  let lastHandledId = "";
  let knownSubmissionId = "";
  let lastHref = location.href;
  const pendingIds = new Set();
  const inFlight = new Set();

  window.addEventListener("message", event => {
    if (event.source !== window || event.origin !== window.location.origin || event.data?.source !== "leetsync") return;
    if (event.data.type === "navigation") {
      onNavigate();
      return;
    }
    inspectPayload(event.data.url, event.data.body);
  });

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id || message?.type !== "syncLatest") return;
    syncLatestAccepted().then(sendResponse).catch(error => sendResponse({ ok: false, error: error.message }));
    return true;
  });

  onBodyReady(() => {
    (document.head || document.documentElement).append(style);
    (document.body || document.documentElement).append(widget);
    widget.addEventListener("click", () => { widget.hidden = true; });
    document.addEventListener("click", onClick, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("popstate", onNavigate);
    setInterval(onNavigate, 1500);
    if (currentSlug()) {
      getSubmissions().then(list => { knownSubmissionId = getId(list[0]); }).catch(() => {});
    }
  });

  function onBodyReady(fn) {
    if (document.body) fn();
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
    if (!(event.ctrlKey || event.metaKey) || event.key !== "Enter") return;
    const target = event.target;
    if (target?.closest?.('input, textarea:not(.inputarea), [contenteditable="true"]')) return;
    waitForNewSubmission();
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

  function inspectPayload(url, bodyText) {
    const path = String(url || "");
    if (!bodyText || typeof bodyText !== "string") return;
    let data;
    try { data = JSON.parse(bodyText); } catch { return; }

    const submitId = String(data?.submission_id || data?.submissionId || "");
    if (VALID_SUBMISSION_ID.test(submitId) && /\/submit\/?(\?|$)/.test(path)) {
      clearTimeout(pollTimer);
      pendingIds.add(submitId);
      show("LeetCode is judging…", "loading", 0);
      finishSubmission(submitId);
      return;
    }

    const checkId = String(data?.submission_id || path.match(/\/submissions\/detail\/(\d+)\/check/)?.[1] || "");
    if (VALID_SUBMISSION_ID.test(checkId) && data?.state === "SUCCESS" && pendingIds.has(checkId)) {
      clearTimeout(pollTimer);
      finishSubmission(checkId);
    }
  }

  async function pollForSubmission(baselineId) {
    const startSlug = currentSlug();
    for (let attempt = 0; attempt < 20; attempt++) {
      await wait(attempt ? 1600 : 800);
      if (inFlight.size || currentSlug() !== startSlug) return;
      try {
        const latest = (await getSubmissions())[0];
        const id = getId(latest);
        if (!VALID_SUBMISSION_ID.test(id) || id === baselineId) continue;
        pendingIds.add(id);
        const status = statusOf(latest);
        if (isPending(status)) {
          show("LeetCode is judging…", "loading", 0);
          continue;
        }
        await finishSubmission(id);
        return;
      } catch (error) {
        if (attempt === 19) show(error.message || "Could not read this submission", "error", 9000);
      }
    }
    if (!inFlight.size && currentSlug() === startSlug) {
      show("Timed out waiting for LeetCode. Use Sync last accepted in the extension.", "error", 10000);
    }
  }

  async function finishSubmission(id) {
    if (!VALID_SUBMISSION_ID.test(id) || inFlight.has(id) || lastHandledId === id) return;
    inFlight.add(id);
    lastHandledId = id;
    knownSubmissionId = id;
    try {
      show("Waiting for verdict…", "loading", 0);
      const judged = await waitForJudge(id);
      const judgedStatus = statusOf(judged);
      if (isPending(judgedStatus)) throw new Error("LeetCode is still judging this submission.");

      show("Syncing to GitHub…", "loading", 0);
      let result;
      try {
        // Send only the validated numeric ID; background.js fetches authoritative code from LeetCode.
        result = await chrome.runtime.sendMessage({
          type: "syncSolution",
          solution: { id }
        });
      } catch (err) {
        if (/context invalidated/i.test(err?.message || "")) {
          throw new Error("LeetSync was updated — reload this page to sync.");
        }
        throw err;
      }

      if (result?.ok) show(result.message || "Synced to GitHub", result.skipped ? "skipped" : "", 7000);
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
    if (!VALID_SUBMISSION_ID.test(id)) return { ok: false, error: "Invalid submission ID." };
    if (inFlight.has(id)) return { ok: false, error: "Sync already in progress for this submission." };
    lastHandledId = "";
    return await finishSubmission(id) || { ok: false, error: "Could not sync." };
  }

  async function waitForJudge(id) {
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        const response = await fetch(`/submissions/detail/${encodeURIComponent(id)}/check/`, { credentials: "include" });
        if (response.ok) {
          const data = await safeJson(response);
          if (data && (data.state === "SUCCESS" || data.state === "FAILURE" || (data.status_msg && !isPending(data.status_msg)))) {
            return data;
          }
        }
      } catch {}
      await wait(1200);
    }
    return {};
  }

  async function getSubmissions() {
    const slug = currentSlug();
    if (!slug) return [];
    try {
      const data = await graphql(`
        query questionSubmissions($titleSlug: String!) {
          questionSubmissionList(offset: 0, limit: 20, questionSlug: $titleSlug) {
            submissions { id statusDisplay lang langName title titleSlug timestamp }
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
            submissions { id statusDisplay lang title titleSlug timestamp }
          }
        }
      `, { offset: 0, limit: 20, slug });
      const list = data?.submissionList?.submissions;
      if (Array.isArray(list)) return list.filter(item => !slug || item.titleSlug === slug || !item.titleSlug);
    } catch {}
    const response = await fetch(`/api/submissions/${encodeURIComponent(slug)}/?offset=0&limit=20`, { credentials: "include" });
    if (!response.ok) throw new Error(`LeetCode submissions request failed (${response.status}).`);
    const data = await safeJson(response);
    if (!data) return [];
    const list = Array.isArray(data) ? data : (data.submissions_dump || data.submissions || data.data?.submissions || []);
    return Array.isArray(list) ? list : [];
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
    const data = await safeJson(response);
    if (!response.ok || !data || data.errors) {
      throw new Error(data?.errors?.[0]?.message || `LeetCode GraphQL request failed (${response.status}).`);
    }
    return data.data;
  }

  async function safeJson(response) {
    const raw = await response.text();
    try { return raw ? JSON.parse(raw) : {}; } catch { return null; }
  }

  function getId(submission) {
    return submission ? String(submission.id || submission.submission_id || "") : "";
  }

  function statusOf(submission = {}) {
    const raw = submission.statusDisplay || submission.status_display || submission.status_msg || submission.status;
    if (raw === 10 || raw === "10" || submission.status_code === 10 || submission.statusCode === 10) return "Accepted";
    return String(raw || "");
  }

  function isPending(status) {
    return /pending|judging|queued|running|started/i.test(String(status));
  }

  function onNavigate() {
    if (location.href === lastHref) return;
    lastHref = location.href;
    clearTimeout(pollTimer);
    knownSubmissionId = "";
    if (currentSlug()) {
      getSubmissions().then(list => { knownSubmissionId = getId(list[0]); }).catch(() => {});
    }
  }

  function wait(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
})();
