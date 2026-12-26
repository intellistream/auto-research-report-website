// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useRef, useState } from "react";
import { createMemoryRouter, Link, RouterProvider, useLocation } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { DirectoryOrigin, useDirectoryHistory, useDirectoryLink } from "./DirectoryHistory";

function Reader() {
  return <Link {...useDirectoryLink("/reports")}>返回</Link>;
}

function Shell() {
  const main = useRef<HTMLElement>(null);
  const { pathname } = useLocation();
  const { origin, capture } = useDirectoryHistory(main);
  const [pending, setPending] = useState(false);
  return <DirectoryOrigin.Provider value={origin}>
    <main ref={main} onClickCapture={capture}>
      {pathname === "/reports" ? <section data-directory-pending={pending || undefined}>
        <Link to="/reports/a" data-directory-item="calendar-a">日历</Link>
        <Link to="/reports/a" data-directory-item="row-a">第一期</Link>
        <Link to="/reports/b" data-directory-item="row-b">第二期</Link>
        <button onClick={() => setPending(false)}>就绪</button>
      </section> : <><Reader /><button onClick={() => setPending(true)}>延迟索引</button></>}
    </main>
  </DirectoryOrigin.Provider>;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function start() {
  vi.spyOn(window, "scrollBy").mockImplementation(() => {});
  const router = createMemoryRouter([{ path: "*", element: <Shell /> }], {
    initialEntries: ["/reports?q=kv"],
  });
  render(<RouterProvider router={router} />);
  return router;
}

it("restores the selected row after the index loads, even if the calendar has the same href", async () => {
  start();
  fireEvent.click(screen.getByText("第一期"));
  fireEvent.click(screen.getByText("延迟索引"));
  const back = screen.getByText("返回");
  expect(back.getAttribute("href")).toBe("/reports?q=kv");
  fireEvent.click(back);
  expect(window.scrollBy).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("就绪"));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByText("第一期")));
  expect(window.scrollBy).toHaveBeenCalledTimes(1);
});

it("prefers the current history entry when going back after a second round trip", async () => {
  const router = start();
  fireEvent.click(screen.getByText("第一期"));
  fireEvent.click(screen.getByText("返回"));
  expect(document.activeElement).toBe(screen.getByText("第一期"));
  fireEvent.click(screen.getByText("第二期"));
  await act(() => router.navigate(-1));
  expect(document.activeElement).toBe(screen.getByText("第二期"));
  await act(() => router.navigate("/reports?q=kv"));
  expect(window.scrollBy).toHaveBeenCalledTimes(2);
});
