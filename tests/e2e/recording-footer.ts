import { expect, type Locator } from "@playwright/test";

/** Choosing a row keeps availability and the action visible above the pinned Get button. */
export async function expectRecordingFooter(foot: Locator) {
  const link = (await foot.getByRole("link").boundingBox())!;
  const note = (await foot.getByRole("status").boundingBox())!;
  const sentence = (await foot.getByTestId("get-line").boundingBox())!;
  const get = (await foot.getByRole("button", { name: "Get this recording", exact: true }).boundingBox())!;
  expect(link.height).toBe(44);
  expect(Math.round(link.y + link.height + 8)).toBe(Math.round(note.y));
  expect(Math.round(note.y + note.height + 8)).toBe(Math.round(sentence.y));
  expect(Math.round(sentence.y + sentence.height + 8)).toBe(Math.round(get.y));
}
