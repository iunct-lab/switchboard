import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Health, WorkMachineRow, WorkMachinesView } from "./api/daemon.ts";
import { WorkMachineSettings } from "./components/WorkMachineSettings.tsx";
import { bundledMachines, canAdd, cardOf, checksText, pairHashAt, pairMark, pairRouteOf, repoChoices, reposParam, shouldPoll, workMachinesOn } from "./workMachines.ts";

const H = "0123456789abcdef".repeat(4);
const health = (workMachines?: boolean) => ({ features: { pty: true, workMachines } }) as Pick<Health, "features">;
const machine = (o: Partial<WorkMachineRow>): WorkMachineRow => ({ name: "pc1", repos: ["a/b"], bucket: "bkt", region: "ap-northeast-1", state: "bundled", at: 1, ...o });
const view = (o: Partial<WorkMachinesView>): WorkMachinesView => ({ side: "instance", machines: [], connection: { state: "none", instanceUrl: null, machine: null, mark: null, until: null, reason: null }, ...o });

test("the card and the approval screen are drawn only when features.workMachines is true", () => {
  expect(workMachinesOn(health(true))).toBe(true);
  expect(workMachinesOn(health(false))).toBe(false);
  expect(workMachinesOn(health(undefined))).toBe(false);
  expect(workMachinesOn(null)).toBe(false);
  // off: the pair hash is not a route, so the app is drawn instead of the approval screen
  expect(pairRouteOf(health(false), `#/work-machines/pair/${H}`)).toBeNull();
  expect(pairRouteOf(health(true), `#/work-machines/pair/${H}`)).toBe(H);
  // off: the card renders nothing at all (its effects, which would read the routes, do not run in a static render)
  const off = renderToStaticMarkup(createElement(WorkMachineSettings, { health: health(false) as Health, clones: [], onTaskStarted: () => {}, onError: () => {}, Card: () => null }));
  expect(off).toBe("");
  expect(renderToStaticMarkup(createElement(WorkMachineSettings, { health: null, clones: [], onTaskStarted: () => {}, onError: () => {}, Card: () => null }))).toBe("");
});

test("the approval route takes only a 64-hex hash after #/work-machines/pair/", () => {
  expect(pairHashAt(`#/work-machines/pair/${H}`)).toBe(H);
  expect(pairHashAt(`#/work-machines/pair/${H.toUpperCase()}`)).toBeNull();
  expect(pairHashAt(`#/work-machines/pair/${H.slice(2)}`)).toBeNull();
  expect(pairHashAt(`#/work-machines/pair/${H}/x`)).toBeNull();
  expect(pairHashAt("#/settings")).toBeNull();
});

test("the mark is the first 8 hex characters as xxxx-xxxx, the same on both screens", () => {
  expect(pairMark(H)).toBe("0123-4567");
});

test("the side picks the card: a work machine shows the connection, the instance the machine list", () => {
  expect(cardOf(view({ side: "instance" }))).toBe("instance");
  expect(cardOf(view({ side: "pc" }))).toBe("pc");
});

test("the check summary reads n/m, and nothing while no check ran", () => {
  expect(checksText(undefined)).toBeNull();
  expect(checksText({ passed: 5, total: 6, failed: [4] })).toEqual({ passed: 5, total: 6 });
});

test("the machines a pairing can bind are the bundled ones (keys still waiting for their pickup)", () => {
  const ms = [machine({ name: "pc1", state: "bundled" }), machine({ name: "pc2", state: "picked" })];
  expect(bundledMachines(ms).map((m) => m.name)).toEqual(["pc1"]);
});

test("the repositories offered are the clones that are not failed, each once; the add takes them joined by +", () => {
  const choices = repoChoices([{ repo: "o/a", state: "cloning" }, { repo: "o/b", state: "failed" }, { repo: "o/a", state: "failed" }, { repo: "o/c", state: "cloning" }]);
  expect(choices).toEqual(["o/a", "o/c"]);
  expect(reposParam(["o/a", "o/c"])).toBe("o/a+o/c");
});

test("the add needs a valid name and at least one repository", () => {
  expect(canAdd("pc1", ["o/a"])).toBe(true);
  expect(canAdd("pc1", [])).toBe(false);
  expect(canAdd("-pc", ["o/a"])).toBe(false);
  expect(canAdd("", ["o/a"])).toBe(false);
});

test("only a connect that waits is read again every few seconds", () => {
  const waiting = view({ side: "pc", connection: { state: "waiting", instanceUrl: "https://i.example", machine: null, mark: "0123-4567", until: 1, reason: null } });
  expect(shouldPoll(waiting)).toBe(true);
  expect(shouldPoll(view({ side: "pc" }))).toBe(false);
  expect(shouldPoll(view({ side: "instance" }))).toBe(false);
  expect(shouldPoll(null)).toBe(false);
});
