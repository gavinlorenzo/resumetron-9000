import assert from "node:assert/strict";
import { after, test } from "node:test";
import { BrowserHost } from "../src/browser.ts";
import { clearBreezyParse } from "../src/forms/breezy.ts";

const browser = new BrowserHost({ headless: true });
after(() => browser.close());

// Breezy's upload button reads "Uploading Resume" while it parses, then adds guessed entries.
const page = (parseMs: number) => `
  <button id="up">Uploading Resume</button>
  <div id="history"></div>
  <script>
    setTimeout(() => {
      document.getElementById("up").textContent = "Attached";
      const h = document.getElementById("history");
      for (const what of ["Dunkin Donuts 01/01/2024", "University 01/01/2023"]) {
        const d = document.createElement("div");
        d.innerHTML = what + ' <a href="" onclick="event.preventDefault(); this.parentElement.remove()">Delete</a>';
        h.appendChild(d);
      }
    }, ${parseMs});
  </script>`;

test("Breezy's parsed history entries are deleted once the upload finishes", async () => {
  const p = await browser.newPage();
  await p.setContent(page(300));
  assert.deepEqual(await clearBreezyParse(p), { uploaded: true, removed: 2 });
  assert.equal(await p.locator("#history div").count(), 0);
  await p.close();
});

test("a Breezy form that insists on typed entries goes to the person", async () => {
  const p = await browser.newPage();
  await p.setContent(`${page(100)}<h3>Work History<span>*</span></h3><a href="">Add Position</a>`);
  assert.deepEqual(await clearBreezyParse(p), { uploaded: true, removed: 2, wantsHistory: true });
  await p.close();
});

test("an upload that never finishes stops the application", async () => {
  const p = await browser.newPage();
  await p.setContent(page(60_000));
  assert.deepEqual(await clearBreezyParse(p, 500), { uploaded: false, removed: 0 });
  await p.close();
});
