import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  assert.deepEqual(r.map((x) => (x.status === "fill" ? x.value : x.status)), [pool.contact.name, pool.contact.email, "Yes", "needs_human", "I agree", "needs_human"]);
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

test("a box that empties itself takes its own suggestion, and is never reported as filled when it stays empty", async () => {
  const page = await browser.newPage();
  await page.setContent(`<form>
    <label for="loc">Current location</label><input id="loc" type="text"><div class="dropdown-results"></div>
    <label for="odd">City *</label><input id="odd" type="text" required></form>
    <script>
      let picked = false;
      loc.addEventListener("keyup", () => { document.querySelector(".dropdown-results").innerHTML = "<div>Dublin, OH, USA</div><div>Columbus, OH, USA</div>"; for (const d of document.querySelectorAll(".dropdown-results div")) d.onmousedown = () => { loc.value = d.textContent; picked = true; }; });
      loc.addEventListener("blur", () => { if (!picked) loc.value = ""; });
      odd.addEventListener("blur", () => { odd.value = ""; });
    </script>`);
  const fields = await extractFields(page);
  const r = fields.map((field) => ({ field, status: "fill" as const, value: field.label.startsWith("City") ? "Columbus" : "Columbus, OH", source: "identity" as const }));
  const failed = await fillForm(page, r);
  assert.equal(await page.locator("#loc").inputValue(), "Columbus, OH, USA");
  assert.equal(failed.length, 1);
  assert.match(failed[0], /^City/);
  await page.close();
});

test("a waiting application is dropped when what you said since rules it out", async () => {
  const { releaseAnswered } = await import("../src/questions.ts");
  const { writeFieldsFile } = await import("../src/packets.ts");
  const { Ledger } = await import("../src/ledger.ts");
  const ledger = new Ledger(":memory:");
  const dir = mkdtempSync(join(tmpdir(), "rt-rules-"));
  ledger.addJobs([{ id: "j1", source: "x", company: "Acme", title: "Clerk", location: "", url: "https://x.example/1", applyUrl: "https://x.example/1", description: "", remote: true, autoApplicable: true } as any], "q:1");
  ledger.setStatus("j1", "matched");
  ledger.setStatus("j1", "needs_human", { packet_dir: dir });
  const label = "Can you work Saturdays, as this role requires?";
  writeFieldsFile(dir, { resumeText: "x", fields: [{ label, kind: "radio", required: true, options: ["Yes", "No"], status: "needs_human", reason: "?" }] });
  const llm = { complete: async () => ({ text: JSON.stringify({ questions: [{ id: "Q1", verdict: "answer", answer: "No", basis: "S1", rulesOut: true }] }), usage: { input: 1, output: 1, cached: 0 } }) };
  assert.equal(await releaseAnswered(ledger, { pool: examplePool(), bank: { answers: [{ match: "weekends", answer: "No weekends" }] } }, llm), 0);
  assert.equal(ledger.get("j1")!.status, "skipped");
  assert.match(ledger.get("j1")!.reason!, /^the form asks "Can you work Saturdays/);
  ledger.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a late confirmation keeps the day the application was sent", async () => {
  const { Ledger } = await import("../src/ledger.ts");
  const ledger = new Ledger(":memory:");
  ledger.addJobs([{ id: "j1", source: "x", company: "Acme", title: "Clerk", location: "", url: "https://x.example/1", applyUrl: "https://x.example/1", description: "", remote: true, autoApplicable: true } as any], "q:1");
  ledger.setStatus("j1", "matched");
  ledger.setStatus("j1", "unconfirmed");
  const sent = ledger.get("j1")!.submitted_at;
  await new Promise((r) => setTimeout(r, 20));
  ledger.setStatus("j1", "submitted");
  assert.equal(ledger.get("j1")!.submitted_at, sent);
  ledger.close();
});
