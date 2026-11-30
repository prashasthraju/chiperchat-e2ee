// Browser tests: real Chrome, isolated profiles, its own backend and Vite on
// spare ports. Needs the Postgres container up and the packages built
// (npm run build:packages). Run: npm run test:e2e --workspace=web
import { after, afterEach, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";

const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const repo = fileURLToPath(new URL("../../..", import.meta.url));
const children = [];
let browser, base;

const freePort = () => new Promise((resolve) => {
  const s = createServer(); s.listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

function start(command, args, cwd, env, readyText) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env: { ...process.env, ...env } });
    children.push(child);
    let out = "";
    const timer = setTimeout(() => reject(new Error(`not ready: ${command}\n${out}`)), 30_000);
    const onData = (d) => { out += d; if (out.includes(readyText)) { clearTimeout(timer); resolve(child); } };
    child.stdout.on("data", onData); child.stderr.on("data", onData);
  });
}

before(async () => {
  const [backendPort, webPort] = [await freePort(), await freePort()];
  await start(process.execPath, ["--import", "tsx", "src/index.ts"], `${repo}/apps/server`,
    { PORT: String(backendPort), AUTH_RATE_LIMIT: "100000" }, "running on port");
  await start("npx", ["vite", "--port", String(webPort), "--strictPort", "--host", "127.0.0.1"], `${repo}/apps/web`,
    { BACKEND_URL: `http://localhost:${backendPort}` }, "Local:");
  base = `https://127.0.0.1:${webPort}/`;
  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, acceptInsecureCerts: true });
});

after(async () => {
  await browser?.close();
  for (const child of children) child.kill("SIGTERM");
});

const contexts = [];
// Each test's browser profiles are closed afterwards so pages do not pile up.
afterEach(async () => {
  await Promise.all(contexts.splice(0).map((context) => context.close().catch(() => undefined)));
});

let n = 0;
const name = (p) => `t_${p}${Date.now().toString(36).slice(-4)}${(n += 1)}`;

// A separate browser profile: its own IndexedDB and localStorage.
async function profile(label) {
  const context = await browser.createBrowserContext();
  contexts.push(context);
  const errors = [];
  const open = async () => {
    const page = await context.newPage();
    await page.setViewport({ width: 1000, height: 700 });
    page.on("pageerror", (e) => errors.push(`${label}: ${e.message}`));
    await page.goto(base, { waitUntil: "networkidle0" });
    return page;
  };
  return { context, open, errors, page: await open() };
}

const text = (page, selector) => page.$eval(selector, (e) => e.textContent).catch(() => null);

async function signUp(page, username, password = "ui-test-password") {
  await page.click("button.link");
  await page.type('input[autocomplete="username"]', username);
  await page.type('input[type="password"]', password);
  await page.click('button[type="submit"]');
  await page.waitForSelector(".sidebar, .error", { timeout: 60_000 });
}
async function signIn(page, username, password = "ui-test-password") {
  await page.type('input[autocomplete="username"]', username);
  await page.type('input[type="password"]', password);
  await page.click('button[type="submit"]');
  await page.waitForSelector(".sidebar, .error", { timeout: 60_000 });
}
async function send(page, peer, message) {
  if (peer) {
    await page.type('input[aria-label="Start a conversation with a username"]', peer);
    await page.click(".new-chat button");
  }
  await page.waitForSelector('input[aria-label="Message"]');
  await page.type('input[aria-label="Message"]', message);
  await page.click(".composer button");
  // Bubbles appear at once as "Sending…"; wait until the send has actually finished.
  await page.waitForFunction((m) => {
    const entry = [...document.querySelectorAll(".entry")].find((e) => e.querySelector(".bubble.out")?.textContent === m);
    return entry && !/Sending/.test(entry.querySelector(".meta").textContent) && !entry.querySelector(".bubble.failed");
  }, { timeout: 30_000 }, message);
}
const bubbles = (page) => page.$$eval(".bubble", (els) => els.map((e) => `${e.classList.contains("out") ? ">" : "<"} ${e.textContent}`));
const waitFor = (page, m) => page.waitForFunction((t) => [...document.querySelectorAll(".bubble")].some((b) => b.textContent === t), { timeout: 30_000 }, m);
async function openPeer(page, peer) {
  const find = (p) => [...document.querySelectorAll("button.peer")].find((b) => b.querySelector(".peer-name")?.textContent === p);
  await page.waitForFunction((p) => [...document.querySelectorAll("button.peer")].some((b) => b.querySelector(".peer-name")?.textContent === p), { timeout: 30_000 }, peer);
  await page.evaluate((p) => [...document.querySelectorAll("button.peer")].find((b) => b.querySelector(".peer-name")?.textContent === p).click(), peer);
}
const clickButton = (page, label) =>
  page.evaluate((l) => [...document.querySelectorAll("button")].find((b) => b.textContent.includes(l)).click(), label);

describe("sign up and sign in", () => {
  it("shows server errors for a duplicate username and a wrong password", async () => {
    const a = await profile("a"); const user = name("dup");
    await signUp(a.page, user);
    await clickButton(a.page, "Sign out");
    await a.page.waitForSelector("form.card");
    await a.page.click("button.link");           // register again with the same name
    await a.page.type('input[autocomplete="username"]', user);
    await a.page.type('input[type="password"]', "ui-test-password");
    await a.page.click('button[type="submit"]');
    await a.page.waitForSelector(".error");
    assert.match(await text(a.page, ".error"), /taken/i);

    await a.page.click("button.link");           // back to log in with a wrong password
    await a.page.$eval('input[type="password"]', (e) => (e.value = ""));
    await a.page.type('input[type="password"]', "wrong-password-1");
    await a.page.click('button[type="submit"]');
    await a.page.waitForFunction(() => /wrong/i.test(document.querySelector(".error")?.textContent ?? ""));
    assert.deepEqual(a.errors, []);
  });

  it("signs back in as the same user and keeps keys and history", async () => {
    const a = await profile("a"); const b = await profile("b");
    const [ua, ub] = [name("a"), name("b")];
    await signUp(a.page, ua); await signUp(b.page, ub);
    await send(a.page, ub, "before sign out");
    await openPeer(b.page, ua); await waitFor(b.page, "before sign out");

    await clickButton(a.page, "Sign out");
    await a.page.waitForSelector("form.card");
    await signIn(a.page, ua);
    await openPeer(a.page, ub);
    assert.ok((await bubbles(a.page)).includes("> before sign out"), "history kept");
    await send(a.page, null, "after sign in");
    await waitFor(b.page, "after sign in");
    assert.deepEqual([...a.errors, ...b.errors], []);
  });
});

describe("messaging in the browser", () => {
  it("keeps working after both users reload the page", async () => {
    const a = await profile("a"); const b = await profile("b");
    const [ua, ub] = [name("a"), name("b")];
    await signUp(a.page, ua); await signUp(b.page, ub);
    await send(a.page, ub, "one");
    await openPeer(b.page, ua); await waitFor(b.page, "one");
    await send(b.page, null, "two"); await waitFor(a.page, "two");

    await a.page.reload({ waitUntil: "networkidle0" }); await a.page.waitForSelector(".sidebar", { timeout: 60_000 });
    await b.page.reload({ waitUntil: "networkidle0" }); await b.page.waitForSelector(".sidebar", { timeout: 60_000 });
    await openPeer(a.page, ub);
    assert.deepEqual(await bubbles(a.page), ["> one", "< two"], "history survives reload");

    await send(a.page, null, "three");
    await openPeer(b.page, ua); await waitFor(b.page, "three");
    await send(b.page, null, "four"); await waitFor(a.page, "four");
    assert.deepEqual([...a.errors, ...b.errors], []);
  });

  it("delivers a message sent while the recipient's tab was closed", async () => {
    const a = await profile("a"); const b = await profile("b");
    const [ua, ub] = [name("a"), name("b")];
    await signUp(a.page, ua); await signUp(b.page, ub);
    await send(a.page, ub, "hello"); await openPeer(b.page, ua); await waitFor(b.page, "hello");
    await b.page.close();
    await send(a.page, null, "while you were away");
    const b2 = await b.open();
    await b2.waitForSelector(".sidebar", { timeout: 60_000 });
    await openPeer(b2, ua);
    await waitFor(b2, "while you were away");
  });

  it("renders message text as text, never as HTML", async () => {
    const a = await profile("a"); const b = await profile("b");
    const [ua, ub] = [name("a"), name("b")];
    await signUp(a.page, ua); await signUp(b.page, ub);
    const payload = '<img src=x onerror="window.__pwned=1"><b>bold</b>';
    await send(a.page, ub, payload);
    await openPeer(b.page, ua); await waitFor(b.page, payload);
    assert.equal(await b.page.evaluate(() => window.__pwned), undefined);
    assert.equal(await b.page.$$eval(".bubble img, .bubble b", (e) => e.length), 0);
  });

  it("reports bad recipients instead of failing silently", async () => {
    const a = await profile("a"); const ua = name("a");
    await signUp(a.page, ua);
    for (const [peer, expected] of [[ua, /yourself/i], ["x y", /3-32/i], ["ab", /3-32/i]]) {
      await a.page.$eval('input[aria-label="Start a conversation with a username"]', (e) => (e.value = ""));
      await a.page.type('input[aria-label="Start a conversation with a username"]', peer);
      await a.page.click(".new-chat button");
      assert.match(await text(a.page, ".error"), expected, peer);
    }
    await a.page.$eval('input[aria-label="Start a conversation with a username"]', (e) => (e.value = ""));
    await a.page.type('input[aria-label="Start a conversation with a username"]', "t_nobody_exists_here");
    await a.page.click(".new-chat button");
    await a.page.waitForFunction(() => /No user named/.test(document.querySelector(".sidebar .error")?.textContent ?? ""), { timeout: 20_000 });
  });
});

describe("browser key ownership", () => {
  it("a different account in the same browser gets a clear screen, and erasing keys lets it start", async () => {
    const a = await profile("a"); const first = name("first"); const second = name("second");
    await signUp(a.page, first);
    await clickButton(a.page, "Sign out");
    await a.page.waitForSelector("form.card");
    await signUp(a.page, second);                     // lands on the problem screen
    await a.page.waitForFunction(() => document.body.textContent.includes("Can't start encrypted chat"), { timeout: 60_000 });
    assert.match(await a.page.evaluate(() => document.body.textContent), new RegExp(first));
    await clickButton(a.page, "Erase this browser");
    await a.page.waitForSelector(".sidebar", { timeout: 60_000 });
    assert.match(await text(a.page, ".sidebar header strong"), new RegExp(second));
  });

  it("an account whose keys were lost can reset and chat again", async () => {
    const a = await profile("a"); const user = name("lost"); const other = name("o");
    const o = await profile("o"); await signUp(o.page, other);
    await signUp(a.page, user);
    // Simulate cleared site data: wipe this browser's keys but keep the login.
    // Done from a page that runs no app code, so nothing holds the database open.
    await a.page.goto(new URL("favicon.svg", base).href);
    await a.page.evaluate(async () => {
      localStorage.removeItem("cipherchat:device");
      await new Promise((r) => { const q = indexedDB.deleteDatabase("signal-protocol-storage"); q.onsuccess = q.onerror = q.onblocked = r; });
    });
    await a.page.goto(base, { waitUntil: "networkidle0" });
    await a.page.waitForFunction(() => document.body.textContent.includes("Reset my keys") || document.querySelector(".sidebar"), { timeout: 60_000 });
    assert.ok(await a.page.evaluate(() => document.body.textContent.includes("Reset my keys")), "shows the reset screen");
    await clickButton(a.page, "Reset my keys");
    await a.page.waitForSelector(".sidebar", { timeout: 60_000 });
    await send(a.page, other, "back online");
    await openPeer(o.page, user); await waitFor(o.page, "back online");
  });

  it("an expired or invalid login token returns to the sign-in screen", async () => {
    const a = await profile("a"); const user = name("tok");
    await signUp(a.page, user);
    await a.page.evaluate(() => {
      const s = JSON.parse(localStorage.getItem("cipherchat:session")); s.token = "not-a-token";
      localStorage.setItem("cipherchat:session", JSON.stringify(s));
    });
    await a.page.reload({ waitUntil: "networkidle0" });
    await a.page.waitForSelector("form.card", { timeout: 20_000 });
  });
});

describe("receiving", () => {
  it("shows an incoming message at once: opens the thread when idle, badges and counts it when busy", async () => {
    const a = await profile("a"); const b = await profile("b"); const c = await profile("c");
    const [ua, ub, uc] = [name("a"), name("b"), name("c")];
    await signUp(a.page, ua); await signUp(b.page, ub); await signUp(c.page, uc);

    await send(a.page, ub, "are you there?");               // Bob is idle
    await waitFor(b.page, "are you there?");                 // opened for him, no click needed
    assert.equal(await b.page.$$eval(".badge", (e) => e.length), 0, "already read, so no badge");

    await send(c.page, ub, "hi from carol");                 // Bob now has Carol's thread open
    await b.page.waitForFunction(() => document.querySelector(".peer.unread"), { timeout: 30_000 });
    await openPeer(b.page, uc);
    await send(a.page, null, "second from alice");           // arrives while Bob looks at Carol
    await b.page.waitForFunction(() => document.querySelector(".badge")?.textContent === "1", { timeout: 30_000 });
    assert.equal(await b.page.title(), "(1) CipherChat");
    assert.match(await b.page.$eval(".peer.unread .preview", (e) => e.textContent), /second from alice/);

    await openPeer(b.page, ua);
    await b.page.waitForFunction(() => document.querySelectorAll(".badge").length === 0);
    assert.equal(await b.page.title(), "CipherChat");
    assert.deepEqual(await bubbles(b.page), ["< are you there?", "< second from alice"]);
  });

  it("deletes a conversation from this browser only", async () => {
    const a = await profile("a"); const b = await profile("b");
    const [ua, ub] = [name("a"), name("b")];
    await signUp(a.page, ua); await signUp(b.page, ub);
    await send(a.page, ub, "to be deleted"); await waitFor(b.page, "to be deleted");
    a.page.once("dialog", (d) => d.accept());
    await clickButton(a.page, "Delete");
    await a.page.waitForFunction(() => document.querySelectorAll(".conversations li").length === 0);
    assert.equal((await bubbles(b.page)).length, 1, "the other side keeps its copy");
  });
});

describe("changed contact keys", () => {
  it("blocks the send with a banner; trusting the new keys and retrying delivers it", async () => {
    const a = await profile("a"); const b = await profile("b");
    const [ua, ub] = [name("a"), name("b")];
    await signUp(a.page, ua); await signUp(b.page, ub);
    await send(a.page, ub, "first"); await waitFor(b.page, "first");
    await send(b.page, null, "ack"); await waitFor(a.page, "ack");

    // Bob loses his browser data and resets his keys.
    await b.page.goto(new URL("favicon.svg", base).href);
    await b.page.evaluate(async () => {
      localStorage.removeItem("cipherchat:device");
      await new Promise((r) => { const q = indexedDB.deleteDatabase("signal-protocol-storage"); q.onsuccess = q.onerror = q.onblocked = r; });
    });
    await b.page.goto(base, { waitUntil: "networkidle0" });
    await b.page.waitForFunction(() => document.body.textContent.includes("Reset my keys"), { timeout: 60_000 });
    await clickButton(b.page, "Reset my keys");
    await b.page.waitForSelector(".sidebar", { timeout: 60_000 });

    // Alice's send is refused, and she is told why and what to do.
    await a.page.type('input[aria-label="Message"]', "are you there?");
    await a.page.click(".composer button");
    await a.page.waitForSelector(".banner.warn", { timeout: 30_000 });
    assert.match(await text(a.page, ".banner.warn"), /security keys changed/i);
    assert.ok(await a.page.$(".bubble.failed"), "the message is marked as failed");

    await clickButton(a.page, "Trust new keys");
    await a.page.waitForSelector(".banner.info", { timeout: 30_000 });
    await clickButton(a.page, "Retry");
    await a.page.waitForFunction(() => !document.querySelector(".bubble.failed") && !/Sending/.test(document.querySelector(".messages").textContent), { timeout: 30_000 });

    await openPeer(b.page, ua);
    await waitFor(b.page, "are you there?");
    await send(b.page, null, "yes, reinstalled"); await waitFor(a.page, "yes, reinstalled");
  });
});

describe("phone layout", () => {
  it("shows one pane at a time and can go back to the list", async () => {
    const a = await profile("a"); const b = await profile("b");
    const [ua, ub] = [name("a"), name("b")];
    await signUp(a.page, ua); await signUp(b.page, ub);
    await a.page.setViewport({ width: 390, height: 780 });
    await send(a.page, ub, "hi");
    const visible = (sel) => a.page.$eval(sel, (e) => getComputedStyle(e).display !== "none");
    assert.equal(await visible(".thread"), true);
    assert.equal(await visible(".sidebar"), false, "list hidden while a thread is open");
    await clickButton(a.page, "Back");
    assert.equal(await visible(".sidebar"), true);
    assert.equal(await visible(".thread"), false);
    await openPeer(a.page, ub);
    assert.equal(await visible(".thread"), true);
  });
});

describe("two tabs of the same account", () => {
  it("only one tab runs the client; the other waits and takes over when it closes", async () => {
    const a = await profile("a"); const b = await profile("b");
    const [ua, ub] = [name("a"), name("b")];
    await signUp(a.page, ua); await signUp(b.page, ub);
    await send(a.page, ub, "hello"); await openPeer(b.page, ua); await waitFor(b.page, "hello");

    const tab2 = await b.open();                       // second tab, same browser profile
    await tab2.waitForFunction(() => document.body.textContent.includes("Open in another tab"), { timeout: 60_000 });

    await send(a.page, null, "ping 1");
    await waitFor(b.page, "ping 1");
    assert.equal((await bubbles(b.page)).filter((m) => m === "< ping 1").length, 1, "shown once");

    await b.page.close();                              // tab 1 closes -> tab 2 takes over
    await tab2.waitForSelector(".sidebar", { timeout: 60_000 });
    await openPeer(tab2, ua);
    assert.deepEqual(await bubbles(tab2), ["< hello", "< ping 1"], "history is intact");
    await send(tab2, null, "pong"); await waitFor(a.page, "pong");
    await send(a.page, null, "ping 2"); await waitFor(tab2, "ping 2");
    assert.deepEqual([...a.errors, ...b.errors], []);
  });
});
