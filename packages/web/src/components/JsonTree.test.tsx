import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test } from "vitest";

import { JsonTree } from "./JsonTree";

test("shows keys and values, opening deeper levels on request", async () => {
  render(<JsonTree value={{ city: "Oslo", nested: { deeper: { leaf: 42 } }, list: [], none: null }} expandDepth={2} />);

  expect(screen.getByText('"city":')).toBeInTheDocument();
  expect(screen.getByText("Oslo", { exact: false })).toBeInTheDocument();
  expect(screen.getByText("[]")).toBeInTheDocument();
  expect(screen.getByText("null")).toBeInTheDocument();
  expect(screen.queryByText("42")).toBeNull();

  await userEvent.click(screen.getByRole("button", { name: /"deeper":/ }));
  expect(screen.getByText("42")).toBeInTheDocument();
});

test("markup in keys and values stays text, and URLs are never links", () => {
  const { container } = render(
    <JsonTree value={{ "<b>key</b>": "<script>alert(1)</script>", url: "javascript:alert(1)" }} />,
  );

  expect(screen.getByText('"<b>key</b>":')).toBeInTheDocument();
  expect(screen.getByText("<script>alert(1)</script>", { exact: false })).toBeInTheDocument();
  expect(container.querySelector("b, script, a")).toBeNull();
});

test("large arrays show the first 200 items behind a Show more button", async () => {
  render(<JsonTree value={Array.from({ length: 250 }, (_, index) => index)} expandDepth={1} />);

  expect(screen.getByText("199")).toBeInTheDocument();
  expect(screen.queryByText("200")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Show 50 more of 50 hidden" }));
  expect(screen.getByText("249")).toBeInTheDocument();
});
