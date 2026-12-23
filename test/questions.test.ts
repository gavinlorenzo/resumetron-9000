import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { BrowserHost } from "../src/browser.ts";
import { extractFields } from "../src/forms/extract.ts";
import { fillForm } from "../src/forms/fill.ts";
import { resolveFields } from "../src/forms/resolve.ts";
import { examplePool, formInputs } from "./helpers.ts";

const browser = new BrowserHost({ headless: true });
after(() => browser.close());

const pool = examplePool();

test("questions on Ashby, Lever and Breezy forms are read by what they ask, and answered", async () => {
  const page = await browser.newPage();
  await page.setContent(readFileSync(new URL("./fixtures/questions.html", import.meta.url), "utf8"));
  const fields = await extractFields(page);
  assert.deepEqual(fields.map((f) => f.label), ["Full name", "Email", "Do you live near Springfield?", "Which state do you live in?", "Privacy policy", "Tell us about yourself"]);
  assert.ok(fields.every((f) => f.required));
  const r = await resolveFields(fields, formInputs(pool, [{ match: "live near", answer: "Yes" }, { match: "privacy policy", answer: "I agree" }]));
  assert.deepEqual(r.map((x) => (x.status === "fill" ? x.value : x.status)), [pool.contact.name, pool.contact.email, "Yes", "I live in a state that is not listed above", "I agree", "needs_human"]);
  await page.evaluate(() => document.querySelector("[data-option=yes]")!.addEventListener("click", () => (document.title = "clicked yes")));
  assert.deepEqual(await fillForm(page, r), []);
  assert.equal(await page.title(), "clicked yes");
});

test("the form waits for the resume to finish uploading", async () => {
  const page = await browser.newPage();
  let uploaded = false;
  await page.route("http://upload.test/**", async (route) => {
    if (route.request().method() === "GET") return route.fulfill({ contentType: "text/html", body: `<label>Resume <input type="file" onchange="fetch('/up', { method: 'POST', body: 'x' })"></label>` });
    await new Promise((done) => setTimeout(done, 1500));
    uploaded = true;
    await route.fulfill({ body: "ok" });
  });
  await page.goto("http://upload.test/");
  const fields = await extractFields(page);
  const file = fileURLToPath(new URL("./fixtures/questions.html", import.meta.url));
  assert.deepEqual(await fillForm(page, [{ field: fields[0], status: "fill", value: file, source: "file" }]), []);
  assert.ok(uploaded);
});
