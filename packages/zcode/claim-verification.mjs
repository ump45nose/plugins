// Optional, non-interactive Aliyun SDK verification for guarded gift claims.
// Each invocation uses a new loopback page and browser session. The page
// receives the public scene configuration only, never a ZCode account or JWT.
import { randomUUID, randomBytes } from "node:crypto"
import { createServer } from "node:http"

const SDK_URL = "https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js"
const DEFAULT_RELAY = "http://127.0.0.1:18795"
const MAX_BODY = 65_536
const sceneField = (v) => typeof v === "string" && v.length > 0 && v.length <= 128 && !/[^A-Za-z0-9_-]/.test(v)
const validProof = (v) => typeof v === "string" && v.length > 0 && v.length <= 16_384 && !/[^\x21-\x7e]/.test(v)

export function claimVerificationOptions(raw) {
  if (raw?.enabled !== true) return null
  try {
    const relay = new URL(raw.relayURL ?? DEFAULT_RELAY)
    // The unauthenticated relay and the temporary page must be local to
    // the same machine. A custom loopback port is supported.
    if (relay.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(relay.hostname) ||
        relay.username || relay.password || relay.pathname !== "/" || relay.search || relay.hash) throw new Error()
    const timeoutMs = raw.timeoutMs ?? 30_000
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120_000) throw new Error()
    return { relayURL: relay.origin, timeoutMs }
  } catch {
    return { error: "Invalid claimVerification options (loopback HTTP relayURL and timeoutMs 1000–120000 required)" }
  }
}

// The SDK owns the verification decision. In particular, never open an
// interactive challenge, synthesize input, or take a proof from fail/onError.
function verificationPage(scene) {
  const config = JSON.stringify(scene).replaceAll("<", "\\u003c")
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>ZCode claim verification</title></head>
<body><p>Running the official ZCode security check. No interaction is requested.</p><div id="captcha"></div><button id="verify" hidden></button>
<script>
const scene = ${config};
let finished = false, scheduled = false, started = false;
function finish(outcome, param) {
  if (finished) return;
  finished = true;
  fetch(location.pathname + '/result', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({outcome, param})}).catch(() => {});
}
window.AliyunCaptchaConfig = {region: scene.region, prefix: scene.prefix};
const script = document.createElement('script');
script.src = ${JSON.stringify(SDK_URL)};
script.onerror = () => finish('failed');
script.onload = () => {
  const loadedAt = Date.now();
  try {
    window.initAliyunCaptcha({
      SceneId: scene.sceneId, mode: 'popup', language: 'cn', element: '#captcha', button: '#verify',
      getInstance(instance) {
        if (scheduled || finished) return;
        scheduled = true;
        // As in the desktop flow, allow two seconds after SDK load before
        // asking its own non-interactive verification method.
        setTimeout(() => {
          if (finished) return;
          started = true;
          try { instance.startTracelessVerification(); } catch { finish('failed'); }
        }, Math.max(0, loadedAt + 2000 - Date.now()));
      },
      success(value) {
        if (started) finish('success', typeof value === 'string' ? value : value?.captchaVerifyParam);
      },
      fail() { finish('captcha'); },
      onError() { finish('failed'); },
    });
  } catch { finish('failed'); }
};
document.head.appendChild(script);
</script></body></html>`
}

async function relay(options, path, body, signal) {
  const response = await fetch(new URL(path, options.relayURL), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal, redirect: "error",
  })
  const result = await response.json()
  if (!response.ok || result?.ok !== true) throw new Error("Browser Relay request failed")
  return result
}

const failed = (why) => ({ outcome: "failed", why })
const captcha = (why) => ({ outcome: "captcha", why })

// The callback endpoint is single-use, loopback only, and unguessable.
// Nothing is written to disk or logged. No relay eval, screenshot or input
// transport is used; the SDK posts its own success directly to the page's
// local server. A separate short cleanup budget always closes our resources.
export async function verifyClaim(sceneConfig, options, signal) {
  if (options?.error) return failed(options.error)
  if (!options || signal.aborted) return failed("ZCode security check timed out")
  if (!sceneField(sceneConfig?.region) || !sceneField(sceneConfig?.prefix) || !sceneField(sceneConfig?.sceneId)) {
    return failed("ZCode security check configuration is incomplete")
  }
  const scene = { region: sceneConfig.region, prefix: sceneConfig.prefix, sceneId: sceneConfig.sceneId }
  const path = "/" + randomBytes(24).toString("base64url")
  const sessionId = "zcode-claim-" + randomUUID()
  let origin, tabId, opening = false, accepted = false
  let settle
  const answer = new Promise((resolve) => { settle = resolve })
  const finish = (result) => {
    if (accepted) return
    accepted = true
    settle(result)
  }
  const abort = () => finish(failed("ZCode security check timed out"))
  signal.addEventListener("abort", abort, { once: true })
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store")
    res.setHeader("Referrer-Policy", "no-referrer")
    const end = (status, body = "") => { res.writeHead(status); res.end(body) }
    if (!origin || req.headers.host !== new URL(origin).host) return end(404)
    if (req.method === "GET" && req.url === path && !accepted) {
      res.setHeader("Content-Type", "text/html; charset=utf-8")
      return end(200, verificationPage(scene))
    }
    if (req.method !== "POST" || req.url !== path + "/result" || req.headers.origin !== origin ||
        req.headers["content-type"] !== "application/json" || accepted) return end(404)
    try {
      let n = 0, chunks = []
      for await (const chunk of req) {
        n += chunk.length
        if (n > MAX_BODY) return end(413)
        chunks.push(chunk)
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
      if (accepted || signal.aborted) return end(409)
      if (body?.outcome === "success" && validProof(body.param)) {
        finish({ outcome: "success", param: body.param, region: scene.region })
      } else if (body?.outcome === "captcha") {
        finish(captcha("the official security check needs interaction"))
      } else {
        finish(failed("the official security check did not succeed"))
      }
      end(204)
    } catch {
      if (!res.headersSent) end(400)
    }
  })
  let result
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", resolve)
    })
    // Keep a handler in place even after the initial listen succeeds.
    origin = `http://127.0.0.1:${server.address().port}`
    signal.throwIfAborted()
    opening = true
    // HTTP cancellation cannot cancel Chrome's tabs.create. Keep its
    // response alive briefly after the verification deadline, so a tab
    // created late is still identified and closed before returning.
    const opened = await relay(options, "/api/tabs/create", { url: origin + path, sessionId }, AbortSignal.timeout(10_000))
    tabId = opened.tabId ?? opened.tab?.id ?? opened.id
    if ((typeof tabId !== "string" && typeof tabId !== "number") || !String(tabId).length) throw new Error()
    result = await answer
  } catch {
    result = failed(signal.aborted ? "ZCode security check timed out" : "Could not open the ZCode security check in Browser Relay")
  } finally {
    signal.removeEventListener("abort", abort)
    finish(failed("ZCode security check closed"))
    // Close our local endpoint before the browser so no late callback can
    // be used. Destroy pending connections instead of waiting on a client.
    await new Promise((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
    if (opening) {
      let cleanupOK = true
      if (tabId != null) {
        try { await relay(options, "/api/tabs/close", { tabId, sessionId }, AbortSignal.timeout(1500)) }
        catch { cleanupOK = false }
      }
      // Also stop a partially created session if opening failed or timed out.
      try { await relay(options, "/api/sessions", { sessionId, action: "stop" }, AbortSignal.timeout(1500)) }
      catch { cleanupOK = false }
      // A transport failure may hide the tab id even though Chrome created
      // it. Recover only the exact, unguessable URL of this invocation;
      // stopping a session releases its tabs but does not close them.
      if (tabId == null || !cleanupOK) {
        const cleanupSession = "zcode-cleanup-" + randomUUID()
        let cleanupUsed = false
        try {
          const response = await fetch(new URL("/api/tabs", options.relayURL), { signal: AbortSignal.timeout(1500), redirect: "error" })
          const listed = await response.json()
          if (!response.ok || listed?.ok !== true || !Array.isArray(listed.tabs)) throw new Error()
          for (const tab of listed.tabs) {
            if (tab.url === origin + path) {
              cleanupUsed = true
              await relay(options, "/api/tabs/close", { tabId: tab.id ?? tab.tabId, sessionId: cleanupSession }, AbortSignal.timeout(1500))
            }
          }
        } catch { cleanupOK = false }
        finally { if (cleanupUsed) await relay(options, "/api/sessions", { sessionId: cleanupSession, action: "stop" }, AbortSignal.timeout(1500)).catch(() => { cleanupOK = false }) }
      }
      if (!cleanupOK) result = failed("Could not clean up the ZCode security check's Browser Relay session")
    }
  }
  if (signal.aborted && result?.outcome === "success") return failed("ZCode security check timed out")
  return result
}
