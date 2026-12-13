import type { RouteObject } from "react-router";

import { AppLayout } from "./components/AppLayout";
import { RequireConnection } from "./components/RequireConnection";
import { ConnectPage } from "./pages/ConnectPage";
import { DiffPage } from "./pages/DiffPage";
import { NotFoundPage } from "./pages/NotFoundPage";
import { TraceDetailPage } from "./pages/TraceDetailPage";
import { TraceListPage } from "./pages/TraceListPage";

export const routes: RouteObject[] = [
  { path: "/connect", element: <ConnectPage /> },
  {
    element: (
      <RequireConnection>
        <AppLayout />
      </RequireConnection>
    ),
    children: [
      { index: true, element: <TraceListPage /> },
      { path: "traces/:traceId", element: <TraceDetailPage /> },
      { path: "diff", element: <DiffPage /> },
      { path: "*", element: <NotFoundPage /> },
    ],
  },
];
