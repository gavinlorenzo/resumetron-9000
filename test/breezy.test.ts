import assert from "node:assert/strict";
import { after, test } from "node:test";
import { BrowserHost } from "../src/browser.ts";
import { clearBreezyParse, typeBreezyHistory } from "../src/forms/breezy.ts";
import type { Pool } from "../src/schema.ts";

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

test("jobs are typed in where the employer insists, with the dates as the resume gives them", async () => {
  const p = await browser.newPage();
  const list = (heading: string, star: string, add: string, key: string) => `<h3><span>${heading}</span>${star}</h3><ul></ul>
    <a href="" ng-click="${add}()" onclick="event.preventDefault(); this.previousElementSibling.insertAdjacentHTML('beforeend', '<li ng-repeat=&quot;x in candidate.${key}&quot;><input type=text><input type=text><textarea></textarea><input type=date></li>')">Add</a>`;
  const role = (id: string, title: string, dates: string) => ({ id, title, dates, bullets: [{ id: `${id}-1`, text: "Served customers." }] });
  const pool = {
    contact: { name: "Sam Park", links: [] },
    sections: [
      { key: "work", heading: "Work Experience", type: "experience", layout: "org-first", entries: [{ id: "a", org: "Corner Shop", roles: [role("a1", "Clerk", "2021 - 2022")] }, { id: "b", org: "Book Barn", roles: [role("b1", "Lead", "2023 - Present")] }] },
      { key: "vol", heading: "Volunteer Experience", type: "experience", layout: "org-first", entries: [{ id: "c", org: "Food Bank", roles: [role("c1", "Volunteer", "2020")] }] },
    ],
  } as unknown as Pool;
  const typed = () => p.locator("li").evaluateAll((ls) => ls.map((l) => [...l.querySelectorAll<HTMLInputElement>("input,textarea")].map((e) => e.value)));

  await p.setContent(list("Work History", " <span>*</span>", "addPosition", "work_history") + list("Education", ' <span style="display:none">*</span>', "addEducation", "education"));
  assert.deepEqual(await typeBreezyHistory(p, pool), { typed: ["Work History (2)"], failed: [] });
  assert.deepEqual(await typed(), [["Book Barn", "Lead", "2023 - Present\nServed customers.", ""], ["Corner Shop", "Clerk", "2021 - 2022\nServed customers.", ""]]);

  await p.setContent(list("Education", " <span>*</span>", "addEducation", "education"));
  assert.deepEqual(await typeBreezyHistory(p, pool), { typed: [], failed: ["Education"] }, "nothing they've said fills it in");
  const degree = { ...pool, sections: [{ key: "edu", heading: "Education", type: "education", entries: [{ id: "f", school: "Trade Institute", degree: "Billing Certificate", date: "2028", left: [], right: [] }, { id: "g", school: "City College", degree: "Associate of Science in Chemistry", date: "2023", left: [], right: [] }, { id: "e", school: "State College", degree: "Bachelor of Science in Biology", date: "May 2027 (expected)", left: [], right: [] }] }] } as unknown as Pool;
  assert.deepEqual(await typeBreezyHistory(p, degree), { typed: ["Education (2)"], failed: [] });
  assert.deepEqual(await typed(), [["State College", "Biology", "Bachelor of Science in Biology, May 2027 (expected)", ""], ["City College", "Chemistry", "Associate of Science in Chemistry, 2023", ""]]);
  await p.close();
});

test("an upload that never finishes stops the application", async () => {
  const p = await browser.newPage();
  await p.setContent(page(60_000));
  assert.deepEqual(await clearBreezyParse(p, 500), { uploaded: false, removed: 0 });
  await p.close();
});
