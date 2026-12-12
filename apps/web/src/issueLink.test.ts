import { describe, expect, test } from "bun:test";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IssueLink } from "./components/BacklogOwner.tsx";
import { issueLinkTarget, OpenIssue } from "./issueLink.ts";

describe("issueLinkTarget", () => {
  test("an Issue's URL goes to the app's page of its workspace and number", () => {
    expect(issueLinkTarget({ workspaceId: "ws_a", number: 12, url: "https://github.com/o/r/issues/12" })).toEqual({ kind: "app", path: "/backlog/ws_a/12", workspaceId: "ws_a", number: 12 });
  });
  test("a repository with no URL still has the page", () => {
    expect(issueLinkTarget({ workspaceId: "ws_a", number: 3, url: "" })).toEqual({ kind: "app", path: "/backlog/ws_a/3", workspaceId: "ws_a", number: 3 });
  });
  test("a PR stays on GitHub", () => {
    const url = "https://github.com/o/r/pull/12";
    expect(issueLinkTarget({ workspaceId: "ws_a", number: 12, url })).toEqual({ kind: "github", href: url });
  });
  test("the same number in another workspace is another path", () => {
    const at = (workspaceId: string) => issueLinkTarget({ workspaceId, number: 7, url: "" });
    expect(at("ws_a")).not.toEqual(at("ws_b"));
    expect(at("ws_b")).toEqual({ kind: "app", path: "/backlog/ws_b/7", workspaceId: "ws_b", number: 7 });
  });
  test("with no number given, an Issue's number is read from its URL", () => {
    expect(issueLinkTarget({ workspaceId: "ws_a", url: "https://github.com/o/r/issues/41" })).toEqual({ kind: "app", path: "/backlog/ws_a/41", workspaceId: "ws_a", number: 41 });
  });
  test("with no workspace the link stays on GitHub, even for an Issue with a number", () => {
    const url = "https://github.com/o/r/issues/41";
    expect(issueLinkTarget({ workspaceId: null, number: 41, url })).toEqual({ kind: "github", href: url });
  });
  test("with neither a number nor an Issue URL the link stays on GitHub", () => {
    expect(issueLinkTarget({ workspaceId: "ws_a", url: "https://github.com/o/r/discussions/4" })).toEqual({ kind: "github", href: "https://github.com/o/r/discussions/4" });
  });
});

describe("IssueLink", () => {
  const props = { workspaceId: "ws_a", number: 12, url: "https://github.com/o/r/issues/12", children: "#12" };

  test("an Issue renders an anchor to the page with no target", () => {
    const html = renderToStaticMarkup(createElement(IssueLink, props));
    expect(html).toBe('<a href="/backlog/ws_a/12">#12</a>');
  });

  test("a PR renders a GitHub link in a new tab", () => {
    const html = renderToStaticMarkup(createElement(IssueLink, { ...props, url: "https://github.com/o/r/pull/12" }));
    expect(html).toContain('href="https://github.com/o/r/pull/12"');
    expect(html).toContain('target="_blank"');
  });

  // no DOM library in the web tests: IssueLink is called inside a render (it reads the OpenIssue context) under a
  // Provider with a spy, and the anchor it returns has its onClick run by hand
  test("an Issue with no number given opens its page from the URL's number on a click", () => {
    const opened: Array<[string, number]> = [];
    let anchor: ReactElement<{ href: string; onClick: (e: unknown) => void }> | null = null;
    const Probe = () => {
      anchor = (IssueLink as unknown as (p: object) => ReactElement<{ href: string; onClick: (e: unknown) => void }>)({ workspaceId: "ws_a", url: "https://github.com/o/r/issues/41", children: "#41" });
      return null;
    };
    renderToStaticMarkup(createElement(OpenIssue.Provider, { value: (w: string, n: number) => opened.push([w, n]) }, createElement(Probe)));
    expect(anchor!.props.href).toBe("/backlog/ws_a/41");
    let prevented = false;
    anchor!.props.onClick({ button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, preventDefault: () => (prevented = true) });
    expect(prevented).toBe(true);
    expect(opened).toEqual([["ws_a", 41]]);
  });

  test("a plain left click opens the page through OpenIssue; a modified one is left to the browser", () => {
    const opened: Array<[string, number]> = [];
    let anchor: ReactElement<{ onClick: (e: unknown) => void }> | null = null;
    const Probe = () => {
      anchor = (IssueLink as unknown as (p: typeof props) => ReactElement<{ onClick: (e: unknown) => void }>)(props);
      return null;
    };
    renderToStaticMarkup(createElement(OpenIssue.Provider, { value: (w: string, n: number) => opened.push([w, n]) }, createElement(Probe)));
    const click = (over: object) => {
      let prevented = false;
      anchor!.props.onClick({ button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, preventDefault: () => (prevented = true), ...over });
      return prevented;
    };
    expect(click({})).toBe(true);
    expect(opened).toEqual([["ws_a", 12]]);
    for (const over of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) expect(click(over)).toBe(false);
    expect(opened).toEqual([["ws_a", 12]]);
  });
});

describe("IssueLink without a GitHub URL", () => {
  test("a child Task of a repository with no URL still opens its page in the app", () => {
    const html = renderToStaticMarkup(createElement(IssueLink, { workspaceId: "ws_a", number: 13, url: "", children: "#13" }));
    expect(html).toBe('<a href="/backlog/ws_a/13">#13</a>');
  });
});

describe("IssueLink in a new tab", () => {
  test("from inside a dialog the app's page opens in a new tab, with no in-page click handling", () => {
    const html = renderToStaticMarkup(createElement(IssueLink, { workspaceId: "ws_a", number: 13, url: "", newTab: true, children: "#13" }));
    expect(html).toBe('<a href="/backlog/ws_a/13" target="_blank" rel="noreferrer">#13</a>');
  });
});
