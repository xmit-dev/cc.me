// Use http://localhost:30307/outline with OUTLINE_PASSKEY_ORIGIN=http://localhost:30307.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const url = process.env.OUTLINE_PASSKEY_TEST_URL;
const saved = page => page.waitForSelector('#status[data-state="saved"]');
const authors = page => page.locator("#tree .content mark[data-author]").evaluateAll(marks =>
  marks.map(mark => ({ id: mark.dataset.author, hue: mark.style.getPropertyValue("--hue") })));

async function contribute(page, text) {
  await page.click("#add");
  await page.fill("#tree textarea", text);
  await page.keyboard.press("Escape");
  await saved(page);
}

async function profile(page, action, name) {
  await page.click("#account");
  if (name) await page.fill("#name", name);
  await page.click(action);
  await page.locator("#profile").waitFor({ state: "hidden" });
  await saved(page);
}

async function checkName(page, name, id) {
  await page.locator("#account").filter({ hasText: name }).waitFor();
  const entry = page.locator("#contributors [data-author]");
  assert.equal(await entry.count(), 1);
  assert.equal(await entry.getAttribute("data-author"), id);
  assert.ok(await entry.evaluate((el, name) => (el.title + " " + el.textContent).includes(name), name));
}

test("a passkey unifies earlier contributions across browsers and sign-out starts a new identity", {
  skip: !url, timeout: 60_000,
}, async t => {
  assert.equal(new URL(url).hostname, "localhost");
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE || "playwright-core");
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
  const errors = [];
  t.after(async () => {
    await browser.close();
    assert.deepEqual(errors, []);
  });

  // Only the virtual passkey is shared. Each page has an isolated cookie jar and local storage.
  async function open(link, credential) {
    const page = await browser.newPage();
    page.setDefaultTimeout(7500);
    page.on("pageerror", e => errors.push(e.message));
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", { options: {
      protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true,
      isUserVerified: true, automaticPresenceSimulation: true,
    } });
    if (credential) await cdp.send("WebAuthn.addCredential", { authenticatorId, credential });
    await page.goto(link);
    await page.waitForSelector("#loading", { state: "hidden" });
    await saved(page);
    return { page, cdp, authenticatorId };
  }

  const { page: first, cdp, authenticatorId } = await open(url);
  await contribute(first, "First browser");
  const [original] = await authors(first);
  assert.ok(original.id && original.hue);
  await profile(first, "#rename", "Guest writer");
  await checkName(first, "Guest writer", original.id);
  await profile(first, "#register", "Ada");
  const [registered] = await authors(first);
  assert.equal(registered.hue, original.hue);
  await checkName(first, "Ada", registered.id);
  const { credentials } = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
  assert.equal(credentials.length, 1);
  assert.ok(credentials[0].isResidentCredential);

  await first.reload();
  await saved(first);
  await checkName(first, "Ada", registered.id);
  await profile(first, "#rename", "Ada Lovelace");
  await checkName(first, "Ada Lovelace", registered.id);
  await first.locator("#participants").filter({ hasText: "1 participant" }).waitFor();
  assert.equal((await first.innerText(".heading")).match(/Ada Lovelace/g)?.length, 1);
  await first.click("#participants");
  await first.locator("#roster .participant").filter({ hasText: "Ada Lovelace (you)" }).waitFor();
  await first.keyboard.press("Escape");

  const { page: second } = await open(first.url(), credentials[0]);
  assert.equal(await second.innerText("#account"), "Set name");
  await first.focus("#title");
  const cursor = second.locator('h1 .remote-cursor[data-label="Ada Lovelace"]');
  await cursor.waitFor();
  assert.equal(await cursor.evaluate(el => {
    // A stationary cursor should still show the name after any animations finish.
    for (const animation of el.getAnimations({ subtree: true })) animation.finish();
    return getComputedStyle(el, "::after").opacity;
  }), "1");
  await first.locator("#title").blur();
  await cursor.waitFor({ state: "detached" });
  await contribute(second, "Second browser");
  const [previous, guest] = await authors(second);
  assert.deepEqual(previous, registered);
  assert.notEqual(guest.id, registered.id);
  assert.notEqual(guest.hue, registered.hue);
  await profile(second, "#login");
  await checkName(second, "Ada Lovelace", registered.id);
  assert.deepEqual(await authors(second), [registered, registered]);
  await first.reload();
  await first.waitForSelector("#loading", { state: "hidden" });
  await saved(first);
  assert.deepEqual(await authors(first), [registered, registered]);

  await profile(second, "#logout");
  assert.equal(await second.innerText("#account"), "Set name");
  await contribute(second, "After sign-out");
  const [a, b, fresh] = await authors(second);
  assert.deepEqual([a, b], [registered, registered]);
  assert.notEqual(fresh.id, registered.id);
  assert.notEqual(fresh.id, guest.id);
  assert.notEqual(fresh.hue, registered.hue);
});
