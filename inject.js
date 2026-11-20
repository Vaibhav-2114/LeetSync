(() => {
  if (window.top !== window || window.__leetsyncHooked) return;
  window.__leetsyncHooked = true;

  const TRACKED_RE = /\/submit\/?(\?|$)|\/submissions\/detail\/\d+\/check/;

  const isTrackedUrl = (url) => Boolean(url && TRACKED_RE.test(String(url)));

  const notify = (url, body) => {
    if (!body || !isTrackedUrl(url)) return;
    window.postMessage(
      { source: "leetsync", type: "network", url: String(url), body },
      window.location.origin
    );
  };

  const notifyNavigation = () => {
    window.postMessage(
      { source: "leetsync", type: "navigation", href: window.location.href },
      window.location.origin
    );
  };

  const originalFetch = window.fetch;
  window.fetch = async function patchedFetch(...args) {
    const response = await originalFetch.apply(this, args);
    try {
      const input = args[0];
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url;
      if (isTrackedUrl(url)) {
        notify(url, await response.clone().text());
      }
    } catch {}
    return response;
  };

  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function patchedOpen(method, url, ...rest) {
    this.__leetsyncUrl = String(url || "");
    return originalOpen.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function patchedSend(...args) {
    if (isTrackedUrl(this.__leetsyncUrl)) {
      this.addEventListener("load", () => {
        try {
          if (!this.responseType || this.responseType === "text") {
            notify(this.__leetsyncUrl, this.responseText);
          }
        } catch {}
      });
    }
    return originalSend.apply(this, args);
  };

  const originalPushState = history.pushState;
  const originalReplaceState = history.replaceState;
  history.pushState = function patchedPushState(...args) {
    const result = originalPushState.apply(this, args);
    notifyNavigation();
    return result;
  };
  history.replaceState = function patchedReplaceState(...args) {
    const result = originalReplaceState.apply(this, args);
    notifyNavigation();
    return result;
  };
})();
