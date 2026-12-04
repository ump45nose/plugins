// Offline end-to-end check-in tests: the vendor and Browser Relay are
// mocked, but the verification page's actual JS and loopback HTTP server
// execute. The SDK fixture supplies synthetic success/fail/error callbacks;
// no real verification or reward API is contacted.
import { test, expect, beforeAll, beforeEach, afterAll } from "bun:test"
import { homedir, tmpdir } from "node:os"
import { realpathSync } from "node:fs"
import { runInNewContext } from "node:vm"

let ZCodeAuthPlugin, resetRateWait, resetClientConfigs, resetDayAnswers
beforeAll(async () => {
  if (![tmpdir(), realpathSync(tmpdir())].some((t) => homedir().startsWith(t))) throw new Error("run with a temporary HOME")
  ;({ ZCodeAuthPlugin, resetRateWait, resetClientConfigs, resetDayAnswers } = await import("./index.mjs"))
})
const realFetch = globalThis.fetch
afterAll(() => { globalThis.fetch = realFetch })
beforeEach(() => {
  resetRateWait()
  resetClientConfigs()
  resetDayAnswers()
})
const now = Math.floor(Date.now() / 1000)
const auth = (exp = now + 86400) => {
  const jwt = ["{}", JSON.stringify({ exp })].map((s) => Buffer.from(s).toString("base64url")).join(".") + ".test-only"
  return { type: "oauth", access: jwt, refresh: JSON.stringify({ site: "zai", jwt, device: "test-device" }), expires: 0 }
}
const ACCOUNT = auth(), OTHER = auth(now + 86401)
const RELAY = "http://127.0.0.1:18795"
const OPTIONS = { enabled: true, timeoutMs: 5000 }
const SCENE = { enabled: true, region: "cn", prefix: "fixture-prefix", sceneId: "fixture-scene", skip_model_request: true }
const wrap = (data) => Response.json({ code: 0, data })
const feed = (plans) => wrap({ deliveries: plans.map((id) => ({ banner: { buttons: [{ action: { type: "claim_zcode_plan", args: { plan_id: id } } }] } })) })
async function checkin(config = OPTIONS, account = ACCOUNT) {
  const hooks = await ZCodeAuthPlugin({}, { claimVerification: config })
  return hooks.auth.checkin(async () => account)
}

function serve({ plans = ["fixture-gift"], scene = SCENE, sdk = "success", claim = () => wrap({}), cleanup = true, badOrigin = false, createError = false, feedStatus = 200, createDelayMs = 0, hang } = {}) {
  const calls = { feed: [], config: [], claims: [], created: [], closed: [], stopped: [], started: [], callbackStatuses: [] }
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input)
    if (url.origin === "https://zcode.z.ai") {
      if (url.pathname === "/api/v1/marketing/touch") {
        calls.feed.push(init)
        if (hang === "feed") return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }))
        return feedStatus === 200 ? feed(plans) : new Response("", { status: feedStatus })
      }
      if (url.pathname === "/api/v1/client/configs") {
        calls.config.push(init)
        if (hang === "config") return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }))
        return wrap({ configs: scene ? { captcha: scene } : {} })
      }
      if (url.pathname === "/api/v1/zcode-plan/billing/claim") {
        calls.claims.push(init)
        if (hang === "claim") return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }))
        return claim(init)
      }
    }
    if (url.origin !== RELAY) throw new Error("Unexpected network request in offline test")
    if (url.pathname === "/api/tabs" && !init.body) return Response.json({ok: true, tabs: []})
    const body = JSON.parse(init.body)
    if (url.pathname === "/api/tabs/create") {
      const n = calls.created.length + 1
      calls.created.push(body)
      if (createError) return Response.json({ ok: false }, { status: 500 })
      const page = new URL(body.url)
      expect(page.hostname).toBe("127.0.0.1")
      const html = await (await realFetch(page)).text()
      expect(html).not.toContain(ACCOUNT.access)
      expect(html).not.toContain(OTHER.access)
      expect(html).not.toContain("test-device")
      expect(html).not.toContain("fixture-gift")
      const js = html.match(/<script>([\s\S]*?)<\/script>/)[1]
      const tasks = []
      const post = async (route, options) => {
        const dest = new URL(route, page)
        const headers = { ...options.headers, Origin: page.origin }
        if (badOrigin) {
          const rejected = await realFetch(dest, { ...options, headers: { ...headers, Origin: "https://example.invalid" } })
          expect(rejected.status).toBe(404)
        }
        const result = await realFetch(dest, { ...options, headers })
        calls.callbackStatuses.push(result.status)
        return result
      }
      const window = { initAliyunCaptcha(opts) {
        expect(window.AliyunCaptchaConfig).toEqual({ region: SCENE.region, prefix: SCENE.prefix })
        expect(opts.SceneId).toBe(SCENE.sceneId)
        const startTracelessVerification = () => {
          calls.started.push(n)
          if (sdk === "success") opts.success("fixture-only-" + n)
          else if (sdk === "invalid") opts.success("bad-receipt\n")
          else if (sdk === "captcha") { opts.fail({ captchaVerifyParam: "never-use-fail-proof" }); opts.success("late-success") }
          else if (sdk === "error") opts.onError({ proof: "never-use-error-proof" })
        }
        opts.getInstance({ startTracelessVerification })
        // Some SDKs announce their instance more than once; start only once.
        opts.getInstance({ startTracelessVerification })
      } }
      runInNewContext(js, {
        window, location: page,
        setTimeout: (run, delay) => { expect(delay).toBeGreaterThanOrEqual(1900); expect(delay).toBeLessThanOrEqual(2000); run() },
        fetch: (...args) => { const p = post(...args); tasks.push(p); return p },
        document: { createElement: () => ({}), head: { appendChild(script) {
          expect(script.src).toBe("https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js")
          script.onload()
        } } },
      })
      await Promise.all(tasks)
      if (createDelayMs) await new Promise((resolve) => setTimeout(resolve, createDelayMs))
      return Response.json({ ok: true, tabId: "tab-" + n })
    }
    if (url.pathname === "/api/tabs/close") { calls.closed.push(body); return Response.json({ ok: cleanup }) }
    if (url.pathname === "/api/sessions") { calls.stopped.push(body); return Response.json({ ok: cleanup }) }
    throw new Error("Unexpected relay method")
  }
  return calls
}
async function cleaned(calls, count = calls.created.length) {
  expect(calls.created).toHaveLength(count)
  expect(calls.closed).toHaveLength(count)
  expect(calls.stopped).toEqual(calls.created.map(({ sessionId }) => ({ sessionId, action: "stop" })))
  for (const [i, created] of calls.created.entries()) {
    expect(calls.closed[i]).toEqual({ tabId: `tab-${i + 1}`, sessionId: created.sessionId })
    await expect(realFetch(created.url)).rejects.toThrow()
  }
}

test("disabled guarded check-in keeps the original captcha result and uses no browser", async () => {
  const c = serve()
  expect((await checkin({ enabled: false })).outcome).toBe("captcha")
  expect(c.created).toEqual([])
  expect(c.claims).toEqual([])
})

test("no gift, unguarded gift, expired session and feed rate limit do not use Browser Relay", async () => {
  let c = serve({ plans: [] })
  expect((await checkin()).outcome).toBe("inactive")
  expect(c.created).toEqual([])
  expect(c.config).toEqual([])
  c = serve({ scene: null })
  expect((await checkin()).outcome).toBe("claimed")
  expect(c.created).toEqual([])
  expect(c.claims[0].headers["X-Aliyun-Captcha-Verify-Param"]).toBeUndefined()
  c = serve()
  expect((await checkin(OPTIONS, auth(now - 20))).outcome).toBe("failed")
  expect(c.feed).toEqual([])
  c = serve({ feedStatus: 429 })
  const rate = await checkin(OPTIONS, OTHER)
  expect(rate.outcome).toBe("failed")
  expect(rate.until).toBeTruthy()
  expect(await checkin(OPTIONS, OTHER)).toEqual(rate)
  expect(c.feed).toHaveLength(1)
  expect(c.created).toEqual([])
})

test("each available guarded plan gets one fresh SDK success, one claim, and isolated cleanup", async () => {
  const c = serve({ plans: ["fixture-gift", "another-fixture"], badOrigin: true })
  expect((await checkin()).outcome).toBe("claimed")
  expect(c.started).toEqual([1, 2])
  expect(c.callbackStatuses).toEqual([204, 204])
  expect(c.claims.map((r) => r.headers["X-Aliyun-Captcha-Verify-Param"])).toEqual(["fixture-only-1", "fixture-only-2"])
  expect(c.claims.map((r) => r.headers["X-Aliyun-Captcha-Verify-Region"])).toEqual(["cn", "cn"])
  expect(c.claims.map((r) => JSON.parse(r.body).plan_id)).toEqual(["fixture-gift", "another-fixture"])
  expect(c.claims.every((r) => r.redirect === "error")).toBe(true)
  expect(new Set(c.created.map((r) => r.sessionId)).size).toBe(2)
  expect((await checkin()).outcome).toBe("done")
  expect(c.claims).toHaveLength(2)
  await cleaned(c, 2)
})

test("same-account concurrent check-ins share one run; other accounts have their own proof", async () => {
  const c = serve()
  const [a, b] = await Promise.all([checkin(), checkin()])
  expect(a).toEqual(b)
  expect(a.outcome).toBe("claimed")
  expect(c.feed).toHaveLength(1)
  expect(c.claims).toHaveLength(1)
  expect((await checkin(OPTIONS, OTHER)).outcome).toBe("claimed")
  expect(c.claims.map((r) => r.headers.Authorization)).toEqual(["Bearer " + ACCOUNT.access, "Bearer " + OTHER.access])
  expect(c.claims.map((r) => r.headers["X-Aliyun-Captcha-Verify-Param"])).toEqual(["fixture-only-1", "fixture-only-2"])
  await cleaned(c, 2)
})

test("the same ZCode user shares one flight across project keys and refreshed JWTs", async () => {
  const account = (key, iat) => {
    const jwt = Buffer.from('{}').toString('base64url') + '.' + Buffer.from(JSON.stringify({ user_id: 'same-user', iat, exp: now + 86400 })).toString('base64url') + '.fixture'
    return { type: 'oauth', access: key, refresh: JSON.stringify({site: 'zai', key, jwt, device: 'fixture-device'}) }
  }
  const c = serve()
  const result = await Promise.all([checkin(OPTIONS, account('project-a', 1)), checkin(OPTIONS, account('team-b', 2))])
  expect(result[0]).toEqual(result[1])
  expect(result[0].outcome).toBe('claimed')
  expect(c.feed).toHaveLength(1)
  expect(c.claims).toHaveLength(1)
  await cleaned(c, 1)
})

test("the same user's later key and refreshed token retain today's claims and rate hold", async () => {
  const account = (key, iat) => {
    const jwt = Buffer.from('{}').toString('base64url') + '.' + Buffer.from(JSON.stringify({ user_id: 'stable-user', iat, exp: now + 86400 })).toString('base64url') + '.fixture'
    return { type: 'oauth', access: key, refresh: JSON.stringify({site: 'zai', key, jwt, device: 'fixture-device'}) }
  }
  let c = serve()
  expect((await checkin(OPTIONS, account('project-a', 1))).outcome).toBe('claimed')
  expect((await checkin(OPTIONS, account('project-b', 2))).outcome).toBe('done')
  expect(c.claims).toHaveLength(1)
  await cleaned(c, 1)
  resetDayAnswers()
  c = serve({feedStatus: 429})
  const held = await checkin(OPTIONS, account('project-a', 1))
  expect(held.outcome).toBe('failed')
  expect(await checkin(OPTIONS, account('project-b', 2))).toEqual(held)
  expect(c.feed).toHaveLength(1)
})

test("a create response arriving after the verification deadline still closes its tab", async () => {
  const c = serve({ createDelayMs: 1200 })
  expect((await checkin({enabled: true, timeoutMs: 1000})).outcome).toBe('failed')
  expect(c.claims).toHaveLength(0)
  await cleaned(c, 1)
})

for (const phase of ['feed', 'config', 'claim']) test(`the total deadline aborts a stalled ${phase} request`, async () => {
  const c = serve({hang: phase})
  const at = Date.now()
  expect((await checkin({enabled: true, timeoutMs: 1000})).outcome).toBe('failed')
  expect(Date.now() - at).toBeLessThan(3000)
  expect(c.claims).toHaveLength(phase === 'claim' ? 1 : 0)
  if (phase === 'claim') await cleaned(c, 1)
})

for (const [sdk, want] of [["captcha", "captcha"], ["invalid", "failed"], ["error", "failed"], ["timeout", "failed"]]) {
  test(`SDK ${sdk} stops without a claim or interactive action`, async () => {
    const c = serve({ sdk, plans: ["fixture-gift", "another-fixture"] })
    const r = await checkin({ ...OPTIONS, timeoutMs: 1000 })
    expect(r.outcome).toBe(want)
    expect(r.message).not.toContain("proof")
    expect(c.claims).toEqual([])
    expect(c.started).toEqual([1])
    if (sdk === "captcha") { expect((await checkin()).outcome).toBe("captcha"); expect(c.started).toEqual([1]) }
    await cleaned(c, 1)
  })
}

test("bad configuration or a relay creation failure never posts a guarded claim", async () => {
  let c = serve({ scene: { ...SCENE, sceneId: null } })
  expect((await checkin()).outcome).toBe("failed")
  expect(c.created).toEqual([])
  expect(c.claims).toEqual([])
  resetClientConfigs()
  c = serve()
  expect((await checkin({ enabled: true, relayURL: "https://remote.invalid" })).outcome).toBe("failed")
  expect(c.created).toEqual([])
  expect(c.claims).toEqual([])
  resetClientConfigs()
  c = serve({ createError: true })
  expect((await checkin()).outcome).toBe("failed")
  expect(c.claims).toEqual([])
  expect(c.stopped).toEqual([{ sessionId: c.created[0].sessionId, action: "stop" }])
  await expect(realFetch(c.created[0].url)).rejects.toThrow()
})

test("a server refusal stops the run and does not disclose the one-time receipt", async () => {
  const c = serve({ plans: ["fixture-gift", "another-fixture"], claim: (r) => Response.json({ code: 3007, msg: r.headers["X-Aliyun-Captcha-Verify-Param"] }, { status: 400 }) })
  const r = await checkin()
  expect(r.outcome).toBe("captcha")
  expect(r.message).not.toContain("fixture-only-1")
  expect(c.claims).toHaveLength(1)
  await cleaned(c, 1)
})

test("a failed cleanup does not spend the receipt", async () => {
  const c = serve({ cleanup: false })
  expect((await checkin()).outcome).toBe("failed")
  expect(c.claims).toEqual([])
  await cleaned(c, 1)
})
