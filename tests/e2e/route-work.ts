import type { Page } from "@playwright/test";

/** The work's reads (the library by work and its own) with `change` applied: a state the suite's server cannot make. */
export async function routeWork(page: Page, workId: string, change: (work: any) => any) {
  await page.route("**/api/library", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const headers = { ...route.request().headers() };
    delete headers["if-none-match"];
    const response = await route.fetch({ headers });
    const works = await response.json();
    await route.fulfill({ status: 200, contentType: "application/json", json: works.map((work: any) => (work.workId === workId ? change(work) : work)) }).catch(() => {});
  });
  await page.route(`**/api/works/${encodeURIComponent(workId)}`, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    await route.fulfill({ response, json: change(await response.json()) }).catch(() => {});
  });
}
