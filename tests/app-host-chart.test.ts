import assert from "node:assert/strict";
import { test } from "node:test";
import { button, dailyButtons, panel, Workspace } from "./helpers/panel-host";
import { waitFor } from "./helpers/wait";

test("the chart explains an interval on hover and focus, follows the keyboard, and closes details with Escape", async t => {
  const workspace = new Workspace();
  const initial = workspace.open();
  const first = await panel(workspace, initial);
  t.after(first.close);
  await waitFor(() => dailyButtons(first.document).length === 7, "Activity chart");
  const view = first.document.defaultView!;
  const columns = () => dailyButtons(first.document);
  const tooltip = () => first.document.querySelector(".chart-tooltip");
  const busiest = initial.buckets.reduce((best, bucket) =>
    bucket.commits > best.commits ? bucket : best,
  );
  const index = initial.buckets.indexOf(busiest);
  assert.equal(tooltip(), null);
  assert.deepEqual(
    columns().map(column => column.tabIndex),
    [-1, -1, -1, -1, -1, -1, 0],
  );
  assert.match(
    columns()[index].getAttribute("aria-label") ?? "",
    new RegExp(`: ${busiest.commits} commits?$`),
  );
  for (const name of ["Date range", "Chart measure"])
    assert.equal(first.document.querySelector(`[aria-label="${name}"]`)?.tagName, "FIELDSET", name);
  for (const name of ["Activity totals"])
    assert.equal(first.document.querySelector(`[aria-label="${name}"]`)?.tagName, "SECTION", name);
  columns()[index].dispatchEvent(new view.MouseEvent("mouseover", { bubbles: true }));
  await waitFor(() => tooltip() !== null, "hover tooltip");
  assert.ok(tooltip()!.textContent!.includes(`${busiest.commits} commits`));
  assert.ok(tooltip()!.textContent!.includes(`+${busiest.additions} added`));
  assert.ok(tooltip()!.textContent!.includes(`−${busiest.deletions} removed`));
  assert.equal(tooltip()!.getAttribute("aria-hidden"), "true");
  columns()[index].dispatchEvent(
    new view.MouseEvent("mouseout", { bubbles: true, relatedTarget: first.document.body }),
  );
  await waitFor(() => tooltip() === null, "tooltip dismissed");
  columns()[0].focus();
  await waitFor(() => tooltip() !== null, "focus tooltip");
  assert.ok(tooltip()!.textContent!.includes(`${initial.buckets[0].commits} commit`));
  const press = (key: string) =>
    first.document.activeElement!.dispatchEvent(
      new view.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
    );
  const tabStops = () => columns().map(column => column.tabIndex);
  assert.deepEqual(tabStops(), [0, -1, -1, -1, -1, -1, -1]);
  press("ArrowLeft");
  assert.equal(first.document.activeElement, columns()[0]);
  press("ArrowRight");
  assert.equal(first.document.activeElement, columns()[1]);
  press("End");
  assert.equal(first.document.activeElement, columns()[6]);
  await waitFor(() => tabStops().indexOf(0) === 6, "the tab stop follows focus");
  assert.equal(tabStops().filter(stop => stop === 0).length, 1);
  press("ArrowRight");
  assert.equal(first.document.activeElement, columns()[6]);
  press("Home");
  assert.equal(first.document.activeElement, columns()[0]);
  await waitFor(
    () => tooltip()?.textContent?.includes(`${initial.buckets[0].commits} commit`) === true,
    "tooltip follows focus",
  );
  assert.equal(first.calls.filter(call => call.name === "query_evidence").length, 0);
  columns()[index].focus();
  columns()[index].click();
  await waitFor(
    () =>
      first.document.querySelector('[aria-label="Activity evidence"]') !== null &&
      first.selectedContext()?.bucketStart === busiest.start,
    "selected interval",
  );
  press("Escape");
  await waitFor(
    () =>
      first.document.querySelector('[aria-label="Activity evidence"]') === null &&
      first.selectedContext()?.bucketStart === null,
    "Escape closes details",
  );
  await waitFor(
    () => first.document.activeElement === columns()[index],
    "focus returns to the interval",
  );
  press("Escape");
  assert.equal(first.selectedContext().bucketStart, null);
  assert.deepEqual(first.errors, []);
});

test("the chart measure switches between commits and lines and tells the conversation", async t => {
  const workspace = new Workspace();
  const initial = workspace.open();
  const first = await panel(workspace, initial);
  t.after(first.close);
  await waitFor(() => dailyButtons(first.document).length === 7, "Activity chart");
  const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
  const heading = () => first.document.querySelector(".chart-heading h2")?.textContent;
  const counts = () =>
    [...first.document.querySelectorAll(".column-count")].map(item => item.textContent);
  assert.equal(heading(), "Commits by author date");
  assert.equal(button(first.document, "Commits").getAttribute("aria-pressed"), "true");
  assert.equal(first.selectedContext().metric, undefined);
  assert.equal(first.document.querySelectorAll(".line-stack").length, 0);
  assert.deepEqual(
    counts(),
    initial.buckets.map(bucket => String(bucket.commits)),
  );
  button(first.document, "Lines").click();
  await waitFor(
    () =>
      heading() === "Lines changed by author date" && first.selectedContext()?.metric === "lines",
    "lines measure",
  );
  assert.equal(button(first.document, "Lines").getAttribute("aria-pressed"), "true");
  assert.deepEqual(
    counts(),
    initial.buckets.map(bucket => compact.format(bucket.additions + bucket.deletions)),
  );
  assert.equal(
    first.document.querySelectorAll(".line-stack").length,
    initial.buckets.filter(bucket => bucket.additions + bucket.deletions > 0).length,
  );
  assert.equal(
    first.document.querySelectorAll(".line-stack .additions-bar").length,
    initial.buckets.filter(bucket => bucket.additions > 0).length,
  );
  assert.ok(first.document.querySelector(".legend")?.textContent?.includes("Added"));
  assert.equal(dailyButtons(first.document).length, 7);
  assert.equal(first.selectedContext().snapshotId, initial.snapshotId);
  assert.equal(
    first.calls.some(call => call.name === "update_board"),
    false,
  );
  const bucket = initial.buckets.find(item => item.commits > 3)!;
  dailyButtons(first.document)[initial.buckets.indexOf(bucket)].click();
  await waitFor(
    () => first.selectedContext()?.bucketStart === bucket.start,
    "selection in lines measure",
  );
  assert.equal(first.selectedContext().metric, "lines");
  button(first.document, "Commits").click();
  await waitFor(
    () => heading() === "Commits by author date" && first.selectedContext()?.metric === undefined,
    "commits measure",
  );
  assert.equal(first.selectedContext().bucketStart, bucket.start);
  assert.equal(first.document.querySelectorAll(".line-stack").length, 0);
  assert.equal(first.messages.length, 0);
  assert.deepEqual(first.errors, []);
});

test("People ranks by lines on request, asks the server for that order, and returns to commits", async t => {
  const workspace = new Workspace();
  const initial = workspace.open();
  const first = await panel(workspace, initial);
  t.after(first.close);
  button(first.document, "People").click();
  await waitFor(() => first.document.querySelectorAll(".person-row").length > 0, "People rows");
  const headline = () => first.document.querySelector(".person-numbers strong")?.textContent ?? "";
  const peopleCalls = () => first.calls.filter(call => call.name === "query_people");
  assert.match(headline(), /commits$/);
  assert.equal(peopleCalls().at(-1)!.arguments?.sort, undefined);
  assert.ok(
    first.document.querySelector(".view-instruction")?.textContent?.includes("ranked by commits"),
  );
  button(first.document, "Lines").click();
  await waitFor(
    () => peopleCalls().at(-1)?.arguments?.sort === "lines" && /lines$/.test(headline()),
    "People ranked by lines",
  );
  assert.deepEqual(peopleCalls().at(-1)!.arguments, {
    board_id: initial.boardId,
    snapshot_id: initial.snapshotId,
    sort: "lines",
  });
  assert.ok(
    first.document
      .querySelector(".view-instruction")
      ?.textContent?.includes("ranked by lines added plus removed"),
  );
  assert.match(first.document.querySelector(".person-numbers")!.textContent!, /% of lines/);
  await waitFor(
    () => first.selectedContext()?.metric === "lines" && first.selectedContext()?.view === "people",
    "lines ranking shared",
  );
  const ranked = peopleCalls().length;
  button(first.document, "Commits").click();
  await waitFor(
    () =>
      peopleCalls().length > ranked &&
      peopleCalls().at(-1)?.arguments?.sort === undefined &&
      /commits$/.test(headline()),
    "People ranked by commits",
  );
  await waitFor(() => first.selectedContext()?.metric === undefined, "commits ranking shared");
  assert.deepEqual(first.errors, []);
});
