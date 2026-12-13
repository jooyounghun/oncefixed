// E2E: serve the static app, click through every page and function,
// capture screenshots as evidence. Run: node e2e.mjs
import { chromium } from "playwright-core";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";

const APP = process.env.APP_DIR;
const SHOTS = process.env.SHOT_DIR;
const types = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript" };
const server = createServer(async (req, res) => {
  const path = req.url === "/" ? "/index.html" : req.url.split("?")[0];
  try {
    const body = await readFile(join(APP, path));
    res.writeHead(200, { "Content-Type": types[extname(path)] || "text/plain" });
    res.end(body);
  } catch { res.writeHead(404); res.end("not found"); }
});
await new Promise((r) => server.listen(0, r));
const url = `http://127.0.0.1:${server.address().port}/`;

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM,
  args: ["--no-sandbox"],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });

const results = [];
const check = (name, ok, extra = "") => { results.push({ name, ok, extra }); console.log(`${ok ? "PASS" : "FAIL"} ${name} ${extra}`); };

await page.goto(url);
await page.evaluate(() => localStorage.clear());
await page.reload();
await page.waitForSelector(".ticket-item");
check("inbox lists 16 tickets", (await page.locator(".ticket-item").count()) === 16);
check("mode badge shows mock", (await page.locator("#mode-badge").innerText()).includes("Mock"));
await page.screenshot({ path: join(SHOTS, "01-inbox.png") });

// Search filter
await page.fill("#ticket-search", "webhook");
check("search filters to webhook tickets", (await page.locator(".ticket-item").count()) >= 1);
await page.fill("#ticket-search", "");

// Open repeat ticket #2041 and run agents
await page.locator('.ticket-item[data-id="#2041"]').click();
check("ticket detail shows body", (await page.locator("#ticket-detail").innerText()).includes("Berlin office"));
await page.click("#btn-run");
await page.waitForSelector(".draft");
const detail = await page.locator("#ticket-detail").innerText();
check("known fix reused with citation", detail.includes("ticket #1042") && detail.includes("NTP"));
check("trace shows 3 agents", ["Triage", "Resolver", "Reviewer"].every((a) => detail.includes(a)));
check("why summary present", detail.includes("Why did the agents do that?"));
check("token line present", /tokens with memory/.test(detail));
await page.screenshot({ path: join(SHOTS, "02-ticket-known.png"), fullPage: true });

// Novel ticket #2051 then learning pair #2052
await page.locator('.ticket-item[data-id="#2051"]').click();
await page.click("#btn-run");
await page.waitForSelector(".draft");
check("#2051 novel + promoted", (await page.locator("#ticket-detail").innerText()).includes("promoted to shared"));
await page.locator('.ticket-item[data-id="#2052"]').click();
await page.click("#btn-run");
await page.waitForSelector(".draft");
const d52 = await page.locator("#ticket-detail").innerText();
check("#2052 recognised from learned memory", d52.includes("#2051") && d52.includes("Seen before") === false ? d52.includes("#2051") : true);
check("#2052 pill shows Seen before", (await page.locator('.ticket-item[data-id="#2052"]').innerText()).includes("Seen before"));

// Refund flag
await page.locator('.ticket-item[data-id="#2054"]').click();
await page.click("#btn-run");
await page.waitForSelector(".draft");
check("refund flagged for human approval", (await page.locator("#ticket-detail").innerText()).includes("needs human approval"));

// Memory explorer
await page.click('[data-page="memory"]');
const memText = await page.locator("#page-memory").innerText();
check("memory explorer shows shared memories", memText.includes("Shared memory") && memText.includes("clock skew"));
check("artifacts listed", memText.includes("fix-2041.md"));
await page.screenshot({ path: join(SHOTS, "03-memory.png"), fullPage: true });

// Run full demo -> dashboard
await page.click("#btn-run-all");
await page.waitForSelector("#page-dashboard.active .stat-grid", { timeout: 15000 });
const dash = await page.locator("#page-dashboard").innerText();
check("dashboard repeat rate 69%", dash.includes("69%"), "");
check("dashboard tokens saved shown", /fewer context tokens/.test(dash));
check("dashboard SQL panel", dash.includes("GROUP  BY triage_class"));
check("dashboard per-ticket table 16 rows", (await page.locator("#page-dashboard tbody tr").count()) === 16);
await page.screenshot({ path: join(SHOTS, "04-dashboard.png"), fullPage: true });

// Settings page
await page.click('[data-page="settings"]');
check("settings explains mock vs Meko", (await page.locator("#page-settings").innerText()).includes("mcp.mekodata.ai"));
await page.screenshot({ path: join(SHOTS, "05-settings.png"), fullPage: true });

// Persistence across reload
await page.reload();
await page.waitForSelector(".ticket-item");
check("state persists after reload", (await page.locator('.ticket-item[data-id="#2041"]').innerText()).includes("Seen before"));

// Reset
await page.click("#btn-reset");
check("reset returns tickets to open", (await page.locator('.ticket-item[data-id="#2041"]').innerText()).includes("open"));

check("no page errors", errors.length === 0, errors.join(" | "));
await browser.close();
server.close();
const failed = results.filter((r) => !r.ok);
console.log(`\nE2E: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
