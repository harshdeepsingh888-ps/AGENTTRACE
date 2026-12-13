import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test } from "vitest";

import { LongText } from "./LongText";

test("long text is cut until the user asks for all of it", async () => {
  const text = "a".repeat(30) + "TAIL";
  render(
    <p data-testid="text">
      <LongText text={text} limit={10} />
    </p>,
  );

  expect(screen.getByTestId("text")).not.toHaveTextContent("TAIL");
  await userEvent.click(screen.getByRole("button", { name: "Show all 34 characters" }));
  expect(screen.getByTestId("text")).toHaveTextContent(text);
});

test("short text is shown whole, with no button", () => {
  render(<LongText text="short" limit={10} />);
  expect(screen.getByText("short")).toBeInTheDocument();
  expect(screen.queryByRole("button")).toBeNull();
});
