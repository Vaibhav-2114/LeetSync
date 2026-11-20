(() => {
  if (window.top !== window) return;

  const HOOK_KEY = Symbol.for("leetsync.hooked");
  if (window[HOOK_KEY]) return;
  Object.defineProperty(window, HOOK_KEY, { value: true, configurable: false, writable: false, enumerable: false });

  const TRACKED_RE = /\/submit\/?(\?|$)|\/submissions\/detail\/\d+\/check/;
  const postMsg = window.postMessage.bind(window);
  const xhrUrls = new WeakMap();

  const isTrackedUrl = (url) => Boolean(url && TRACKED_RE.test(String(url)));

  const notify = (url, body) => {
    if (!body || !isTrackedUrl(url)) return;
    postMsg(
      { source: "leetsync", type: "network", url: String(url), body: String(body) },
      window.location.origin
    );
  };

  const notifyNavigation = () => {
    postMsg(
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
    xhrUrls.set(this, String(url || ""));
    return originalOpen.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function patchedSend(...args) {
    const trackedUrl = xhrUrls.get(this);
    if (isTrackedUrl(trackedUrl)) {
      this.addEventListener("load", () => {
        try {
          if (!this.responseType || this.responseType === "text") {
            notify(trackedUrl, this.responseText);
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
